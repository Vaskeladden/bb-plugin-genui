// @vitest-environment jsdom
// A questionnaire, in the reply and in "Your next move": one Send posts every
// answer as the user's message, and the message field is never written to.
// Each test has its own thread: picks and sent answers are remembered per
// block.
import { act } from "react";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenQuestionsBanner } from "./OpenQuestions";
import { SlotFence } from "./SlotFence";

declare const jsdom: { window: Window };

const { sdk, rpc, threads, composer, toastError } = vi.hoisted(() => {
  type Row = { id: string; role: "assistant" | "user"; text: string };
  const threads: Record<string, Row[]> = {};
  const sdk = {
    subscribe: () => () => {},
    threads: {
      send: vi.fn((_input: { threadId: string; mode: string; input: { type: string; text: string }[] }) => Promise.resolve()),
      conversationOutline: ({ threadId }: { threadId: string }) =>
        Promise.resolve({ items: (threads[threadId] ?? []).map(({ id, role, text }) => ({ id, role, preview: text.slice(0, 200) })) }),
      timeline: ({ threadId }: { threadId: string }) =>
        Promise.resolve({ rows: (threads[threadId] ?? []).map((row) => ({ ...row, kind: "conversation" })), timelinePage: { olderCursor: null } }),
    },
  };
  /** The thread's message field: nothing here may write to it. */
  const composer = {
    threadId: "",
    handle: null as unknown,
    replace: vi.fn(),
    insert: vi.fn(),
    submit: vi.fn(),
  };
  composer.handle = {
    get scope() {
      return { kind: "thread", threadId: composer.threadId };
    },
    get key() {
      return `thread:${composer.threadId}`;
    },
    isRunning: false,
    isSubmitting: false,
    draft: { text: "", mentions: [], attachments: [] },
    text: "",
    isEmpty: true,
    replace: composer.replace,
    insert: composer.insert,
    focus() {},
    onSubmitted: () => () => {},
    submit: composer.submit,
  };
  const rpc = { call: () => Promise.resolve(null) };
  return { sdk, rpc, threads, composer, toastError: vi.fn() };
});

vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  useComposer: () => composer.handle,
  useComposers: () => [composer.handle],
  useSdk: () => sdk,
  useBbNavigate: () => ({}),
  useRpc: () => rpc,
  useRealtime: () => {},
  useSettings: () => ({ values: { animations: false }, isLoading: false }),
  experimental_Icon: () => <span aria-hidden="true" />,
  Markdown: ({ content }: { content: string }) => <p>{content}</p>,
}));

vi.mock("sonner", () => ({ toast: { error: toastError, success: vi.fn() } }));

const ASK = `$who = "Only the owner"
$days = ["Saturday"]
$notes = ""
Card("Before I build it", [
  Form([
    Plan([{title: "Add the picker"}, {title: "Save the date"}, {title: "Email a calendar file", optional: true}]),
    Radio($who, [{value: "Only the owner"}, {value: "Anyone with the link", detail: "less safe"}], label: "Who can change it?"),
    Checklist($days, ["Saturday", "Sunday"], label: "Which closed days?"),
    TextArea($notes, label: "Anything else")
  ])
])`;

const RECOMMENDED = [
  "Steps you accept: 1, 2 (skipping 3)",
  "Who can change it?: Only the owner (recommended)",
  "Which closed days?: Saturday (recommended)",
  "Anything else: none",
].join("\n");

let count = 0;
let threadId = "";

const fence = (code: string): string => "```ui\n" + code + "\n```";

/** A new thread whose newest reply holds `blocks`. */
function reply(...blocks: string[]): string {
  threadId = `thr_q${++count}`;
  composer.threadId = threadId;
  threads[threadId] = [
    { id: `${threadId}:user:1`, role: "user", text: "What next?" },
    { id: `${threadId}:assistant:1`, role: "assistant", text: blocks.map(fence).join("\n\n") },
  ];
  return threadId;
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn++) await act(async () => {});
}

/** The reply's blocks, each its own root as BB mounts them. */
async function inReply(...blocks: string[]): Promise<HTMLElement[]> {
  const message = { id: `${threadId}:assistant:1`, threadId, turnId: "turn", projectId: "project" };
  const roots = blocks.map(
    (code, index) => render(<SlotFence language="ui" status="closed" code={code} index={index} message={message} Original={() => <pre />} />).container,
  );
  await settle();
  return roots;
}

async function inBox(): Promise<HTMLElement> {
  const { container } = render(<OpenQuestionsBanner />);
  await settle();
  const box = container.querySelector<HTMLElement>("[data-genui-open-questions]");
  if (box === null) throw new Error("Your next move is not shown");
  return box;
}

const radio = (root: HTMLElement, name: RegExp) => within(root).getByRole("radio", { name });
const box = (root: HTMLElement, name: RegExp) => within(root).getByRole("checkbox", { name });
const send = (root: HTMLElement) => within(root).getByRole("button", { name: /^(Send|Sent|Sendt)$/ }) as HTMLButtonElement;

async function press(button: HTMLElement): Promise<void> {
  await act(async () => {
    fireEvent.click(button);
  });
}

/** What was posted, as the user's message. */
function posted(): string {
  expect(sdk.threads.send).toHaveBeenCalledTimes(1);
  const [input] = sdk.threads.send.mock.calls[0]!;
  expect(input).toMatchObject({ threadId, mode: "queue-if-active", input: [{ type: "text", mentions: [] }] });
  // Sent as the person: no sending thread or plugin on it.
  expect(Object.keys(input).sort()).toEqual(["input", "mode", "threadId"]);
  return input.input[0]!.text;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("CSS", { supports: () => false });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("localStorage", jsdom.window.localStorage);
  localStorage.clear();
  sdk.threads.send.mockClear();
});

afterEach(() => {
  cleanup();
  // The message field is never written to or sent by a questionnaire.
  expect(composer.replace).not.toHaveBeenCalled();
  expect(composer.insert).not.toHaveBeenCalled();
  expect(composer.submit).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

describe("a questionnaire in a reply", () => {
  it("has one Send, with the agent's picks preselected and marked", async () => {
    reply(ASK);
    const [root] = await inReply(ASK);
    expect(radio(root!, /Only the owner/).getAttribute("aria-checked")).toBe("true");
    expect(radio(root!, /Only the owner/).textContent).toContain("Recommended");
    expect(radio(root!, /Anyone with the link/).textContent).not.toContain("Recommended");
    expect(box(root!, /Saturday/).textContent).toContain("Recommended");
    expect(box(root!, /Email a calendar file/).getAttribute("aria-checked")).toBe("false");
    expect(box(root!, /Email a calendar file/).textContent).toContain("Optional");
    expect(within(root!).getAllByRole("button", { name: "Send" })).toHaveLength(1);
    expect(within(root!).queryByText("In your message")).toBeNull();
  });

  it("posts one message with a line per question, then locks and shows what it sent", async () => {
    reply(ASK);
    const [root] = await inReply(ASK);
    await press(send(root!));
    expect(posted()).toBe(RECOMMENDED);
    expect(send(root!).textContent).toBe("Sent");
    expect(send(root!).disabled).toBe(true);
    expect(within(root!).getByRole("status").textContent).toBe(RECOMMENDED);
    expect(root!.querySelector("fieldset")!.disabled).toBe(true);
    // A click on a locked choice changes nothing.
    fireEvent.click(radio(root!, /Anyone with the link/));
    expect(radio(root!, /Only the owner/).getAttribute("aria-checked")).toBe("true");
  });

  it("sends what the user changed, without the recommended mark", async () => {
    reply(ASK);
    const [root] = await inReply(ASK);
    await press(box(root!, /Save the date/));
    await press(box(root!, /Email a calendar file/));
    await press(radio(root!, /Anyone with the link/));
    await press(box(root!, /Sunday/));
    fireEvent.change(within(root!).getByLabelText("Anything else"), { target: { value: "first\nsecond" } });
    await press(send(root!));
    expect(posted()).toBe(
      [
        "Steps you accept: 1, 3 (skipping 2)",
        "Who can change it?: Anyone with the link",
        "Which closed days?: Saturday, Sunday",
        "Anything else: first / second",
      ].join("\n"),
    );
  });

  it("offers Other on a single choice: picking it focuses the field, and its text is the answer", async () => {
    reply(ASK);
    const [root] = await inReply(ASK);
    await press(radio(root!, /^Other$/));
    const field = within(root!).getByRole("textbox", { name: "Other" });
    expect(document.activeElement).toBe(field);
    expect(radio(root!, /Only the owner/).getAttribute("aria-checked")).toBe("false");
    fireEvent.change(field, { target: { value: "Can the partner too?" } });
    await press(send(root!));
    expect(posted()).toContain("Who can change it?: Other: Can the partner too?\n");
  });

  it("says an empty Other is empty, and a listed pick puts it away", async () => {
    reply(ASK);
    const [root] = await inReply(ASK);
    await press(radio(root!, /^Other$/));
    await press(radio(root!, /Only the owner/));
    expect(within(root!).queryByRole("textbox", { name: "Other" })).toBeNull();
    await press(radio(root!, /^Other$/));
    await press(send(root!));
    expect(posted()).toContain("Who can change it?: Other: (empty)\n");
  });

  it("keeps the picks across a remount", async () => {
    reply(ASK);
    const [first] = await inReply(ASK);
    await press(radio(first!, /^Other$/));
    fireEvent.change(within(first!).getByRole("textbox", { name: "Other" }), { target: { value: "Both" } });
    await press(box(first!, /Save the date/));
    cleanup();
    const [again] = await inReply(ASK);
    expect((within(again!).getByRole("textbox", { name: "Other" }) as HTMLInputElement).value).toBe("Both");
    expect(box(again!, /Save the date/).getAttribute("aria-checked")).toBe("false");
    await press(send(again!));
    expect(posted()).toContain("Steps you accept: 1 (skipping 2, 3)\nWho can change it?: Other: Both");
    cleanup();
    const [locked] = await inReply(ASK);
    expect(send(locked!).disabled).toBe(true);
  });

  it("stays open and says why when the send fails", async () => {
    reply(ASK);
    const [root] = await inReply(ASK);
    sdk.threads.send.mockImplementationOnce(() => Promise.reject(new Error("Offline")));
    await press(send(root!));
    expect(toastError).toHaveBeenCalledWith("Offline");
    expect(send(root!).textContent).toBe("Send");
    expect(send(root!).disabled).toBe(false);
  });

  it("closes without a Send once the user wrote something else", async () => {
    const id = reply(ASK);
    threads[id]!.push({ id: `${id}:user:2`, role: "user", text: "Never mind" });
    const [root] = await inReply(ASK);
    expect(within(root!).queryByRole("button", { name: /^Send/ })).toBeNull();
    expect(root!.querySelector("fieldset")!.disabled).toBe(true);
  });

  it("covers every asking block of the reply with one Send", async () => {
    const second = `Card("Cache", [Button("In memory", variant: "primary"), Button("Redis")])`;
    reply(ASK, second);
    const [one, two] = await inReply(ASK, second);
    expect(within(one!).queryByRole("button", { name: "Send" })).toBeNull();
    await press(send(two!));
    expect(posted()).toBe(`${RECOMMENDED}\nCache: In memory (recommended)`);
    expect(one!.querySelector("fieldset")!.disabled).toBe(true);
  });
});

describe("DoThis", () => {
  const TASKS = `Form([DoThis([
  {title: "Approve the grant", steps: ["Open the console.", {run: "cloudctl approve 12"}]},
  {title: "Approve the pull request"}
])])`;

  it("shows each task's steps with its command to copy, and says which are done", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    reply(TASKS);
    const [root] = await inReply(TASKS);
    expect(within(root!).getByText("Open the console.")).toBeTruthy();
    await press(within(root!).getByRole("button", { name: "Copy command" }));
    expect(writeText).toHaveBeenCalledWith("cloudctl approve 12");
    // Nothing ticked is nothing to send.
    expect(send(root!).disabled).toBe(true);
    await press(box(root!, /Approve the grant/));
    await press(send(root!));
    expect(posted()).toBe("Do this: done 1 (not done 2)");
    expect((box(root!, /Approve the pull request/) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("choice buttons and a Decision", () => {
  it("picks first and sends with Send; links stay buttons", async () => {
    const code = `Card("Which cache?", [
  Button("In memory · no new service", variant: "primary"),
  Button("Redis", Send("Use Redis")),
  Button("Docs", OpenUrl("https://example.com"))
])`;
    reply(code);
    const [root] = await inReply(code);
    expect(radio(root!, /In memory/).getAttribute("aria-checked")).toBe("true");
    await press(radio(root!, /Redis/));
    expect(sdk.threads.send).not.toHaveBeenCalled();
    expect(within(root!).getByRole("button", { name: /Docs/ })).toBeTruthy();
    await press(send(root!));
    expect(posted()).toBe("Which cache?: Use Redis");
  });

  it("waits for a pick when no button is recommended", async () => {
    const code = `Card("Which cache?", [Button("In memory"), Button("Redis")])`;
    reply(code);
    const [root] = await inReply(code);
    expect(send(root!).disabled).toBe(true);
    await press(radio(root!, /Redis/));
    await press(send(root!));
    expect(posted()).toBe("Which cache?: Redis");
  });

  it("preselects a Decision's leader, with Other beside the options", async () => {
    const code = `Card("Queue", [Decision([{name: "Alpha", scores: [5]}, {name: "Beta", scores: [2]}], ["Speed"])])`;
    reply(code);
    const [root] = await inReply(code);
    expect(radio(root!, /Alpha/).textContent).toContain("Recommended");
    expect(radio(root!, /^Other$/)).toBeTruthy();
    await press(radio(root!, /Beta/));
    await press(send(root!));
    expect(posted()).toBe("Queue: Beta");
  });
});

describe("in Your next move", () => {
  it("sends the same message as the reply, from one Send under the box", async () => {
    reply(ASK);
    const root = await inBox();
    expect(within(root).getAllByRole("button", { name: "Send" })).toHaveLength(1);
    expect(root.textContent).not.toContain("Sends when you pick");
    await press(send(root));
    expect(posted()).toBe(RECOMMENDED);
    expect(send(root).textContent).toBe("Sent");
  });

  it("never sends on the pick, even with a single question", async () => {
    const code = `Card("Which cache?", [Button("In memory"), Button("Redis")])`;
    reply(code);
    const root = await inBox();
    await press(radio(root, /Redis/));
    expect(sdk.threads.send).not.toHaveBeenCalled();
    await press(send(root));
    expect(posted()).toBe("Which cache?: Redis");
  });

  it("covers two asking blocks with one Send", async () => {
    const second = `Card("Cache", [Button("In memory", variant: "primary"), Button("Redis")])`;
    reply(ASK, second);
    const root = await inBox();
    expect(within(root).getAllByRole("button", { name: "Send" })).toHaveLength(1);
    await press(send(root));
    expect(posted()).toBe(`${RECOMMENDED}\nCache: In memory (recommended)`);
  });
});

describe("in Norwegian", () => {
  it("shows and sends the design's words", async () => {
    const code = `$hvem = "Bare kunden"
$beskjed = "Push i appen"
Form([
  Plan([{title: "Legg til velger"}, {title: "Lagre dagen"}, {title: "Send kalenderfil", optional: true}]),
  Radio($hvem, ["Bare kunden", "Alle med lenken"], label: "Hvem kan endre dagen?"),
  Radio($beskjed, ["Push i appen", "SMS"], label: "Hvordan skal kunden få beskjed?")
], lang: "nb")`;
    reply(code);
    const [root] = await inReply(code);
    expect(within(root!).getByText("Steg du godtar")).toBeTruthy();
    expect(radio(root!, /Bare kunden/).textContent).toContain("Anbefalt");
    expect(box(root!, /Send kalenderfil/).textContent).toContain("Valgfritt");
    await press(send(root!));
    expect(posted()).toBe(
      ["Steg du godtar: 1, 2 (hopper over 3)", "Hvem kan endre dagen?: Bare kunden (anbefalt)", "Hvordan skal kunden få beskjed?: Push i appen (anbefalt)"].join("\n"),
    );
    expect(send(root!).textContent).toBe("Sendt");
  });
});
