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
import { UiDirective } from "./UiDirective";
import { READ_TIMEOUT_MS } from "./replyText";

declare const jsdom: { window: Window };

const { sdk, rpc, threads, composer, stored, toastError } = vi.hoisted(() => {
  type Row = { sourceSeqEnd?: number; id: string; role: "assistant" | "user"; text: string };
  const threads: Record<string, Row[]> = {};
  const changes = new Map<string, (event: unknown) => void>();
  const sdk = {
    changes,
    subscribe: ({ threadId, callback }: { threadId?: string; callback: (event: unknown) => void }) => {
      if (threadId) changes.set(threadId, callback);
      return () => { if (threadId) changes.delete(threadId); };
    },
    threads: {
      send: vi.fn((_input: { threadId: string; mode: string; input: { type: string; text: string }[] }) => Promise.resolve()),
      events: { list: vi.fn(({ threadId, afterSeq }: { threadId: string; afterSeq: string }) => {
        const seq = Number(afterSeq) + 1;
        const item = { type: "agentMessage", id: threadId + "-i1" };
        return Promise.resolve(seq === 42 ? [{ type: "item/completed", seq, data: { item } }] : []);
      }) },
      conversationOutline: ({ threadId }: { threadId: string }) =>
        Promise.resolve({ items: (threads[threadId] ?? []).map(({ id, role, text, sourceSeqEnd }) => ({ id, role, messageSeq: sourceSeqEnd, preview: text.slice(0, 200) })) }),
      timeline: ({ threadId }: { threadId: string }) =>
        Promise.resolve({ rows: (threads[threadId] ?? []).map((row) => ({ ...row, kind: "conversation" })), timelinePage: { olderCursor: null } }),
    },
  };
  /** The thread's message field: nothing here may write to it. */
  const composer = {
    threadId: "",
    running: false,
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
    get isRunning() {
      return composer.running;
    },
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
  /** The spec behind a stored `::ui` (or one per id), what its fetch waits for, and whether it fails. */
  const stored = { source: "", byId: {} as Record<string, string>, wait: Promise.resolve(), fails: false };
  const rpc = {
    call: (method: string, params: { id?: string }) => {
      if (method !== "get_ui") return Promise.resolve(null);
      if (stored.fails) return Promise.reject(new Error("offline"));
      return stored.wait.then(() => ({ source: stored.byId[params.id ?? ""] ?? stored.source }));
    },
  };
  return { sdk, rpc, threads, composer, stored, toastError: vi.fn() };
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

/** BB's conversation row id of a thread's `reply`th agent message (the `message.id` slots get); its item id ends it. */
const row = (thread: string, reply = 1): string => `${thread}:assistant:kind:assistant|turn:${thread}-t${reply}|parent:root|item:${thread}-i${reply}`;

/** The line after a block's answers that says which block they answer: the reply's item id and the block, from 1. */
const answers = (block = 1, lang: "en" | "nb" = "en", reply = 1): string => `${lang === "nb" ? "Svar på skjema" : "Answer to form"} ${threadId}-i${reply}#${block}`;

/** The reply's text now holds `blocks`, as when a block's spec changed (a page read before keeps the old text). */
function rewrite(...blocks: string[]): void {
  threads[threadId]![1]!.text = blocks.map(fence).join("\n\n");
}

/** A new thread whose newest reply holds `blocks`. */
function reply(...blocks: string[]): string {
  threadId = `thr_q${++count}`;
  composer.threadId = threadId;
  threads[threadId] = [
    { id: `${threadId}:user:1`, role: "user", text: "What next?" },
    { id: row(threadId), role: "assistant", text: blocks.map(fence).join("\n\n") },
  ];
  return threadId;
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn++) await act(async () => {});
}

/** The reply's blocks, each its own root as BB mounts them. */
async function inReply(...blocks: string[]): Promise<HTMLElement[]> {
  const message = { id: row(threadId), threadId, turnId: "turn", projectId: "project" };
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
  const ballot = /\n(?:Answer to form|Svar på skjema) /.test(input.input[0]!.text);
  expect(input).toMatchObject({ threadId, mode: ballot ? "auto" : "queue-if-active", input: [{ type: "text", mentions: [] }] });
  if (ballot) expect(input).toMatchObject({ pluginSubmission: { pluginId: "genui", data: { form: expect.any(String), attempt: expect.any(String) } } });
  expect(input).not.toHaveProperty("originPluginId");
  expect(input).not.toHaveProperty("senderThreadId");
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
  composer.running = false;
  stored.wait = Promise.resolve();
  stored.byId = {};
  stored.fails = false;
  sdk.threads.send.mockClear();
  composer.replace.mockClear();
  composer.insert.mockClear();
});

afterEach(() => {
  cleanup();
  // The message field is never written to or sent by a questionnaire.
  expect(composer.replace).not.toHaveBeenCalled();
  expect(composer.insert).not.toHaveBeenCalled();
  expect(composer.submit).not.toHaveBeenCalled();
  vi.useRealTimers();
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
    expect(posted()).toBe(`${RECOMMENDED}\n${answers()}`);
    expect(send(root!).textContent).toBe("Sent");
    expect(send(root!).disabled).toBe(true);
    expect(within(root!).getByRole("status").textContent).toBe(`${RECOMMENDED}\n${answers()}`);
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
        answers(),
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

  it("sends nothing while an Other is empty, says why, and a listed pick puts it away", async () => {
    reply(ASK);
    const [root] = await inReply(ASK);
    await press(radio(root!, /^Other$/));
    await press(radio(root!, /Only the owner/));
    expect(within(root!).queryByRole("textbox", { name: "Other" })).toBeNull();
    await press(radio(root!, /^Other$/));
    // Other questions are answered: it is this one that holds the Send.
    expect(send(root!).disabled).toBe(true);
    expect(root!.textContent).toContain("Write your answer under «Other» to send");
    fireEvent.change(within(root!).getByRole("textbox", { name: "Other" }), { target: { value: "  " } });
    expect(send(root!).disabled).toBe(true);
    fireEvent.change(within(root!).getByRole("textbox", { name: "Other" }), { target: { value: "Both" } });
    expect(send(root!).disabled).toBe(false);
    expect(root!.textContent).not.toContain("Write your answer under «Other» to send");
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
    expect(posted()).toBe(`${RECOMMENDED}\n${answers(1)}\nCache: In memory (recommended)\n${answers(2)}`);
    expect(one!.querySelector("fieldset")!.disabled).toBe(true);
  });
});

describe("the block a Send names", () => {
  const CACHE = `Card("Cache", [Button("In memory", variant: "primary"), Button("Redis")])`;
  /** A reply with `text`, its `code` rendered as BB's `index`th ```ui. */
  async function rendered(text: string, code: string, index: number): Promise<HTMLElement> {
    reply();
    threads[threadId]![1]!.text = text;
    const message = { id: row(threadId), threadId, turnId: "turn", projectId: "project" };
    const { container } = render(<SlotFence language="ui" status="closed" code={code} index={index} message={message} Original={() => <pre />} />);
    await settle();
    return container;
  }

  it("counts the reply's ```ui fences as findFences does: not an ```app, not a quoted one", async () => {
    const text = ["```ui", `Text("Status only")`, "```", "```app", "<p>app</p>", "```", "> ```ui", `> Text("quoted")`, "> ```", "~~~ui.x", CACHE, "~~~"].join("\n");
    // BB's renderer counts the quoted ```ui: the form is its third, findFences' second.
    const root = await rendered(text, CACHE, 2);
    await press(send(root));
    expect(posted()).toBe(`Cache: In memory (recommended)\n${answers(2)}`);
  });

  it("names no block («#?») for a form findFences does not count", async () => {
    const quoted = ["> ```ui", ...CACHE.split("\n").map((line) => `> ${line}`), "> ```"].join("\n");
    const root = await rendered(quoted, CACHE, 0);
    await press(send(root));
    expect(posted()).toBe(`Cache: In memory (recommended)\nAnswer to form ${threadId}-i1#?`);
  });

  it("is one block in the reply and in Your next move after a quoted ```ui, with one key and one place", async () => {
    const quoted = ["> ```ui", `> Text("an example")`, "> ```"].join("\n");
    const chat = await rendered([quoted, "```ui", CACHE, "```"].join("\n"), CACHE, 1);
    const root = await inBox();
    // The reply's copy folds: Your next move shows the same block, by BB's renderer index.
    expect(chat.textContent).toContain("Answer in Your next move below");
    expect(within(root).getAllByRole("button", { name: "Send" })).toHaveLength(1);
    await press(send(root));
    expect(posted()).toBe(`Cache: In memory (recommended)\n${answers(1)}`);
  });

  it("sends with «#?» when the reply's text never comes, instead of holding the Send for good", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const timeline = sdk.threads.timeline;
    sdk.threads.timeline = () => new Promise(() => {});
    try {
      const root = await rendered(["```ui", CACHE, "```"].join("\n"), CACHE, 0);
      expect(send(root).disabled).toBe(true);
      for (const ms of [READ_TIMEOUT_MS, 4_000, READ_TIMEOUT_MS, 4_000, READ_TIMEOUT_MS]) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
        await settle();
      }
      expect(root.textContent).not.toContain("A part of this reply could not be loaded");
      expect(send(root).disabled).toBe(false);
      await press(send(root));
      expect(posted()).toBe(`Cache: In memory (recommended)\nAnswer to form ${threadId}-i1#?`);
    } finally {
      sdk.threads.timeline = timeline;
    }
  });

  it("holds the Send until the reply's text is read", async () => {
    let read: () => void = () => {};
    const timeline = sdk.threads.timeline;
    sdk.threads.timeline = (input) => new Promise((resolve) => (read = () => resolve(timeline(input))));
    try {
      const root = await rendered(["```ui", CACHE, "```"].join("\n"), CACHE, 0);
      expect(send(root).disabled).toBe(true);
      await act(async () => read());
      await settle();
      expect(send(root).disabled).toBe(false);
      await press(send(root));
      expect(posted()).toBe(`Cache: In memory (recommended)\n${answers(1)}`);
    } finally {
      sdk.threads.timeline = timeline;
    }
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
    expect(posted()).toBe(`Do this: done 1 (not done 2)\n${answers()}`);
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
    expect(posted()).toBe(`Which cache?: Use Redis\n${answers()}`);
  });

  it("waits for a pick when no button is recommended", async () => {
    const code = `Card("Which cache?", [Button("In memory"), Button("Redis")])`;
    reply(code);
    const [root] = await inReply(code);
    expect(send(root!).disabled).toBe(true);
    await press(radio(root!, /Redis/));
    await press(send(root!));
    expect(posted()).toBe(`Which cache?: Redis\n${answers()}`);
  });

  it("preselects a Decision's leader, with Other beside the options", async () => {
    const code = `Card("Queue", [Decision([{name: "Alpha", scores: [5]}, {name: "Beta", scores: [2]}], ["Speed"])])`;
    reply(code);
    const [root] = await inReply(code);
    expect(radio(root!, /Alpha/).textContent).toContain("Recommended");
    expect(radio(root!, /^Other$/)).toBeTruthy();
    await press(radio(root!, /Beta/));
    await press(send(root!));
    expect(posted()).toBe(`Queue: Beta\n${answers()}`);
  });
});

describe("in Your next move", () => {
  it("sends the same message as the reply, from one Send under the box", async () => {
    reply(ASK);
    const root = await inBox();
    expect(within(root).getAllByRole("button", { name: "Send" })).toHaveLength(1);
    expect(root.textContent).not.toContain("Sends when you pick");
    await press(send(root));
    expect(posted()).toBe(`${RECOMMENDED}\n${answers()}`);
    expect(send(root).textContent).toBe("Sent");
  });

  it("never sends on the pick, even with a single question", async () => {
    const code = `Card("Which cache?", [Button("In memory"), Button("Redis")])`;
    reply(code);
    const root = await inBox();
    await press(radio(root, /Redis/));
    expect(sdk.threads.send).not.toHaveBeenCalled();
    await press(send(root));
    expect(posted()).toBe(`Which cache?: Redis\n${answers()}`);
  });

  it("covers two asking blocks with one Send", async () => {
    const second = `Card("Cache", [Button("In memory", variant: "primary"), Button("Redis")])`;
    reply(ASK, second);
    const root = await inBox();
    expect(within(root).getAllByRole("button", { name: "Send" })).toHaveLength(1);
    await press(send(root));
    expect(posted()).toBe(`${RECOMMENDED}\n${answers(1)}\nCache: In memory (recommended)\n${answers(2)}`);
  });
});

describe("in Norwegian", () => {
  it("echoes a key only once when the label still includes it", async () => {
    const code = `$a = "Ja"
Form([Radio($a, ["Ja", "Nei"], label: "Dato (C1234)", finding: "C1234")], lang: "nb")`;
    reply(code);
    const [root] = await inReply(code);
    await press(within(root!).getByRole("button", { name: "Send · 1 ja" }));
    expect(posted()).toBe(`Dato (C1234): Ja (anbefalt)\n${answers(1, "nb")}`);
  });

  it("counts only Ja on finding Radios and keeps the keys in the answer", async () => {
    const code = `$a = "Ja"
$b = "Ja"
Form([
  Radio($a, ["Ja", "Nei", "Vent"], label: "Rette datoen?", finding: "C1234"),
  Radio($b, ["Ja", "Nei", "Vent"], label: "Rette tiden?", finding: "C1235")
], lang: "nb")`;
    reply(code);
    const [root] = await inReply(code);
    const view = within(root!);
    expect(root!.textContent).not.toContain("C1234");
    expect(view.getByRole("button", { name: "Send · 2 ja" })).toBeTruthy();
    await press(view.getAllByRole("radio", { name: "Vent" })[0]!);
    expect(view.getByRole("button", { name: "Send · 1 ja" })).toBeTruthy();
    await press(view.getAllByRole("radio", { name: "Annet" })[1]!);
    fireEvent.change(view.getByRole("textbox"), { target: { value: "ja, kjør" } });
    await press(view.getByRole("button", { name: "Send · 0 ja" }));
    expect(posted()).toBe(`Rette datoen? (C1234): Vent\nRette tiden? (C1235): Annet: ja, kjør\n${answers(1, "nb")}`);
  });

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
    // A screen reader hears the step in the form's language too.
    expect(box(root!, /^Steg 3: Send kalenderfil$/)).toBeTruthy();
    await press(send(root!));
    expect(posted()).toBe(
      ["Steg du godtar: 1, 2 (hopper over 3)", "Hvem kan endre dagen?: Bare kunden (anbefalt)", "Hvordan skal kunden få beskjed?: Push i appen (anbefalt)", answers(1, "nb")].join("\n"),
    );
    expect(send(root!).textContent).toBe("Sendt");
  });
});

describe("one message per questionnaire", () => {
  it("posts once, however many of its Sends are pressed while it is on the way", async () => {
    reply(ASK);
    const [one] = await inReply(ASK);
    const [two] = await inReply(ASK);
    let arrive = (): void => {};
    sdk.threads.send.mockImplementationOnce(() => new Promise<void>((resolve) => (arrive = resolve)));
    await press(send(one!));
    expect(send(two!).disabled).toBe(true);
    await press(send(two!));
    // Nothing changes while it is on the way: it would be left out of the message.
    expect(two!.querySelector("fieldset")!.disabled).toBe(true);
    await act(async () => arrive());
    expect(posted()).toBe(`${RECOMMENDED}\n${answers()}`);
    expect(send(two!).textContent).toBe("Sent");
  });

  it("sends a completed message mid-turn exactly once with both forms", async () => {
    const id = reply(ASK, ASK);
    composer.running = true;
    threads[id]![1]!.sourceSeqEnd = 42;
    const [first, last] = await inReply(ASK, ASK);
    expect(first!.querySelector("[data-genui-send]")).toBeNull();
    expect(send(last!).disabled).toBe(false);
    await press(send(last!));
    expect(posted()).toBe(`${RECOMMENDED}\n${answers()}\n${RECOMMENDED}\n${answers(2)}`);
  });

  it("verifies the completed question before an out-of-order rejected steer", async () => {
    const id = reply(ASK);
    composer.running = true;
    threads[id]![0]!.id = id + ":user-seed:10";
    threads[id]![1]!.sourceSeqEnd = 42;
    threads[id]!.push({ id: id + ":user-seed:3", role: "user", text: "Old steer" });
    const [inline] = await inReply(ASK);
    expect(send(inline!).disabled).toBe(false);
  });

  it("keeps stored questions out of the banner when a later fence is unclosed", async () => {
    const id = reply();
    stored.source = ASK;
    threads[id]![1]!.text = '::ui{id="abcde12345"}\n\n' + fence(ASK).slice(0, -3);
    const banner = render(<OpenQuestionsBanner />);
    await settle();
    expect(banner.container.querySelector("[data-genui-send]")).toBeNull();
  });

  it("checks a completion immediately even when a failed read has scheduled a retry", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const id = reply(ASK);
    composer.running = true;
    threads[id]![1]!.sourceSeqEnd = 42;
    sdk.threads.events.list.mockRejectedValueOnce(new Error("offline"));
    const [inline] = await inReply(ASK);
    expect(send(inline!).disabled).toBe(true);
    await act(async () => {
      sdk.changes.get(id)!({ changes: ["events-appended"], metadata: { eventTypes: ["item/completed"] } });
      await vi.advanceTimersByTimeAsync(200);
    });
    await settle();
    expect(send(inline!).disabled).toBe(false);
  });

  it.each(["[ci watcher] Green", "Yes\nAnswer to form earlier#1"])("waits for completion across mid-message input: %s", async (text) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const id = reply(ASK);
    composer.running = true;
    threads[id]![1]!.sourceSeqEnd = 39;
    threads[id]!.push({ id: id + ":user-seed:40", role: "user", text });
    const [inline] = await inReply(ASK);
    const banner = render(<OpenQuestionsBanner />);
    await settle();
    expect(inline!.querySelector("[data-genui-send] button:enabled")).toBeNull();
    expect(banner.container.querySelector("[data-genui-send]")).toBeNull();
    threads[id]![1]!.sourceSeqEnd = 42;
    await act(async () => {
      sdk.changes.get(id)!({ changes: ["events-appended"], metadata: { eventTypes: ["item/completed"] } });
      await vi.advanceTimersByTimeAsync(200);
    });
    await settle();
    expect(send(banner.container).disabled).toBe(false);
    await press(send(banner.container));
    expect(posted()).toBe(`${RECOMMENDED}\n${answers()}`);
  });

  it("opens inline and in Your next move on completion without waiting for a new turn", async () => {
    const id = reply(ASK);
    composer.running = true;
    threads[id]![1]!.sourceSeqEnd = 41;
    const [inline] = await inReply(ASK);
    const { container: box } = render(<OpenQuestionsBanner />);
    await settle();
    expect(send(inline!).disabled).toBe(true);
    expect(box.querySelector("[data-genui-send]")).toBeNull();
    threads[id]![1]!.sourceSeqEnd = 42;
    await act(async () => {
      sdk.changes.get(id)!({ changes: ["events-appended"], metadata: { eventTypes: ["item/completed"] } });
      await new Promise((resolve) => setTimeout(resolve, 220));
    });
    await settle();
    expect(send(box).disabled).toBe(false);
    expect(inline!.querySelector("[data-genui-send]")).toBeNull();
    await press(send(box));
    expect(posted()).toBe(`${RECOMMENDED}\n${answers()}`);
  });

  it("retires the older inline form even when the latest question is folded", async () => {
    const id = reply(ASK);
    threads[id]!.push({ id: row(id, 2), role: "assistant", text: fence(ASK) });
    localStorage.setItem(`bb.genui.questions.folded:${id}`, "1");
    const [inline] = await inReply(ASK);
    await inBox();
    expect(inline!.querySelector("[data-genui-send]")).toBeNull();
    expect(inline!.querySelector("fieldset")!.disabled).toBe(true);
  });

  it("keeps a completed message with an unclosed second fence from sending a partial answer", async () => {
    const id = reply(ASK, ASK);
    threads[id]![1]!.text = threads[id]![1]!.text.slice(0, -3);
    const [first] = await inReply(ASK);
    const message = { id: row(id), threadId: id, turnId: "turn", projectId: "project" };
    const { container } = render(<SlotFence language="ui" status="unclosed" code={ASK} index={1} message={message} Original={() => <pre />} />);
    const banner = render(<OpenQuestionsBanner />);
    await settle();
    expect(first!.querySelector("[data-genui-send]")).toBeNull();
    expect(send(container).disabled).toBe(true);
    expect(banner.container.querySelector("[data-genui-send]")).toBeNull();
  });

  it("waits for the reply to be finished: a later block of it may not be on screen yet", async () => {
    reply(ASK);
    composer.running = true;
    const [root] = await inReply(ASK);
    expect(send(root!).disabled).toBe(true);
    expect(root!.textContent).toContain("Send opens when the reply is finished");
    cleanup();
    // A CI result after the finished reply does not answer it.
    const id = reply(ASK);
    threads[id]![1]!.sourceSeqEnd = 42;
    threads[id]!.push({ id: `${id}:user:2`, role: "user", text: "[ci watcher] Checks passed" });
    const [later] = await inReply(ASK);
    expect(send(later!).disabled).toBe(false);
  });

  it("keeps a stored UI's picks and answer to its own reply", async () => {
    const id = reply(ASK);
    stored.source = `Card("Which cache?", [Button("In memory"), Button("Redis")])`;
    const show = async (messageId: string) => {
      const message = { id: messageId, threadId: id, turnId: "turn", projectId: "project" };
      const { container } = render(<UiDirective attributes={{ id: "abcde12345" }} source="::ui" message={message} openWorkspaceFile={null} />);
      await settle();
      return container;
    };
    const first = await show(row(id));
    await press(radio(first, /Redis/));
    await press(send(first));
    expect(posted()).toBe(`Which cache?: Redis\n${answers(1001)}`);
    const next = await show(row(id, 2));
    expect(send(next).textContent).toBe("Send");
    expect(radio(next, /Redis/).getAttribute("aria-checked")).toBe("false");
  });

  it("shares what the user changed between two views of a block", async () => {
    reply(ASK);
    const [one] = await inReply(ASK);
    const [two] = await inReply(ASK);
    fireEvent.change(within(one!).getByLabelText("Anything else"), { target: { value: "from the reply" } });
    await press(box(two!, /Sunday/));
    expect((within(two!).getByLabelText("Anything else") as HTMLTextAreaElement).value).toBe("from the reply");
    expect(box(one!, /Sunday/).getAttribute("aria-checked")).toBe("true");
    await press(send(one!));
    expect(posted()).toContain("Which closed days?: Saturday, Sunday\nAnything else: from the reply");
  });

  it("keeps a tick on its task and an exclusion on its step when the list changes", async () => {
    // A line each: a component is found again by where it stands in the spec.
    const form = (steps: string, tasks: string) => `Form([\nPlan([${steps}]),\nDoThis([${tasks}])\n])`;
    const step = `{title: "Add the picker"}, {title: "Save the date"}`;
    const task = `{title: "Approve the grant"}, {title: "Approve the pull request"}`;
    const before = form(step, task);
    const after = form(`{title: "Draw it"}, ${step}`, `{title: "Rotate the key"}, ${task}`);
    reply(before);
    const [first] = await inReply(before);
    await press(box(first!, /Save the date/));
    await press(box(first!, /Approve the pull request/));
    cleanup();
    rewrite(after);
    const [again] = await inReply(after);
    expect(box(again!, /Approve the pull request/).getAttribute("aria-checked")).toBe("true");
    expect(box(again!, /Approve the grant/).getAttribute("aria-checked")).toBe("false");
    await press(send(again!));
    expect(posted()).toBe(`Steps you accept: 1, 2 (skipping 3)\nDo this: done 3 (not done 1, 2)\n${answers()}`);
  });

  it("lists answers picked on a component in the order they stand, not as clicked", async () => {
    const code = `Card("Review", [
  Form([TextArea($note, label: "Note")]),
  Findings([{title: "Leaks a handle", file: "a.ts", line: 1, severity: "error"}, {title: "Misses a case", file: "b.ts", line: 2, severity: "error"}])
])
$note = ""`;
    reply(code);
    const [root] = await inReply(code);
    await press(within(root!).getByRole("button", { name: /Leaks a handle/ }));
    await press(within(root!).getByRole("button", { name: /Misses a case/ }));
    const [first, second] = within(root!).getAllByRole("button", { name: /Fix this/ });
    await press(second!);
    await press(first!);
    await press(send(root!));
    const message = posted();
    expect(message.indexOf("Leaks a handle")).toBeGreaterThan(-1);
    expect(message.indexOf("Leaks a handle")).toBeLessThan(message.indexOf("Misses a case"));
  });
});

describe("which Buttons are a question", () => {
  it("reads a Grid of choices as the one question it shows", async () => {
    const code = `Card("Which cache?", [Grid([Button("In memory"), Button("Redis"), Button("None")])])`;
    reply(code);
    const [root] = await inReply(code);
    expect(within(root!).getAllByRole("radiogroup", { name: "Which cache?" })).toHaveLength(1);
    await press(radio(root!, /Redis/));
    await press(send(root!));
    expect(posted()).toBe(`Which cache?: Redis\n${answers()}`);
  });

  it("reads each choice beside other content as its own question, as it is drawn", async () => {
    const code = `Card("Cache", [Row([Text("Pick"), Button("In memory"), Button("Redis")])])`;
    reply(code);
    const [root] = await inReply(code);
    await press(radio(root!, /In memory/));
    await press(radio(root!, /Redis/));
    await press(send(root!));
    expect(posted()).toBe(`Cache: In memory\nCache (2): Redis\n${answers()}`);
  });

  it("leaves Send buttons and FollowUps beside a Form to the message field", async () => {
    const code = `Card("Queue", [
  Form([Radio($who, ["Me", "Them"], label: "Who?")]),
  Button("Show the log", Send("Show me the log")),
  FollowUps(["What does it cost?"])
])
$who = "Me"`;
    reply(code);
    const [root] = await inReply(code);
    expect(within(root!).getAllByRole("radiogroup")).toHaveLength(1);
    await press(within(root!).getByRole("button", { name: /Show the log/ }));
    await press(within(root!).getByRole("button", { name: /What does it cost/ }));
    // The message field's draft, as the answer sheet's edits leave it.
    type Draft = { text: string; mentions: unknown[]; attachments: unknown[] };
    const draft = composer.replace.mock.calls.reduce<Draft>((current, [edit]) => (edit as (draft: Draft) => Draft)(current), { text: "", mentions: [], attachments: [] });
    const written = draft.text;
    expect(written).toContain("Show me the log");
    expect(written).toContain("What does it cost?");
    await press(send(root!));
    expect(posted()).toBe(`Who?: Me (recommended)\n${answers()}`);
    // Written on purpose: the check after each test is for the questionnaire.
    composer.replace.mockClear();
  });
});

describe("a Decision with moved weights", () => {
  const CODE = `Card("Queue", [Decision([{name: "Alpha", scores: [5, 1]}, {name: "Beta", scores: [2, 4]}], [{name: "Speed", weight: 3}, {name: "Cost", weight: 1}])])`;
  const raise = (root: HTMLElement, name: string) => within(root).getAllByRole("button", { name: `Raise weight of ${name}` })[0]!;

  it("follows the leader, which is no longer the recommended one", async () => {
    reply(CODE);
    const [root] = await inReply(CODE);
    expect(radio(root!, /Alpha/).getAttribute("aria-checked")).toBe("true");
    for (let step = 0; step < 6; step++) await press(raise(root!, "Cost"));
    expect(radio(root!, /Beta/).getAttribute("aria-checked")).toBe("true");
    expect(radio(root!, /Alpha/).textContent).toContain("Recommended");
    await press(send(root!));
    const [line, source] = posted().split("\n");
    expect(line).toMatch(/^Queue: Beta \(weights: Speed 3, Cost \d+\)$/);
    expect(source).toBe(answers());
  });

  it("sends the moved weights beside an Other, on their own line", async () => {
    reply(CODE);
    const [root] = await inReply(CODE);
    await press(raise(root!, "Cost"));
    await press(radio(root!, /^Other$/));
    fireEvent.change(within(root!).getByRole("textbox", { name: "Other" }), { target: { value: "Neither" } });
    await press(send(root!));
    expect(posted()).toMatch(/^Queue: Other: Neither\nQueue \(weights\): Speed 3, Cost \d+\nAnswer to form thr_q\d+-i1#1$/);
  });

  it("uses the Form's language for its own words", async () => {
    const code = `Form([Decision([{name: "Alfa", scores: [5]}, {name: "Beta", scores: [2]}], ["Fart"])], lang: "nb")`;
    reply(code);
    const [root] = await inReply(code);
    expect(root!.textContent).toContain("2 alternativer · 1 kriterium");
    expect(root!.textContent).toContain("Alfa leder med");
    expect(root!.textContent).not.toMatch(/Decision|options|Weights|Ranking|Reset/);
    expect(within(root!).getByRole("radiogroup", { name: "Beslutning" })).toBeTruthy();
  });
});

describe("single choices drawn as tiles or a dropdown", () => {
  const arrow = (from: HTMLElement) => fireEvent.keyDown(from, { key: "ArrowRight" });

  it("keeps OptionCards' Other inside its radio group, reached by the arrow keys", async () => {
    const code = `$size = "Small"
Form([OptionCards($size, [{value: "Small", title: "Small"}, {value: "Large", title: "Large"}], label: "How big?")])`;
    reply(code);
    const [root] = await inReply(code);
    const group = within(root!).getByRole("radiogroup", { name: "How big?" });
    expect(within(group).getByRole("radio", { name: /^Other$/ })).toBeTruthy();
    await act(async () => void arrow(radio(root!, /Large/)));
    expect(radio(root!, /^Other$/).getAttribute("aria-checked")).toBe("true");
    expect(radio(root!, /^Other$/).tabIndex).toBe(0);
    expect(radio(root!, /Small/).tabIndex).toBe(-1);
    fireEvent.change(within(root!).getByRole("textbox", { name: "Other" }), { target: { value: "Medium" } });
    await press(send(root!));
    expect(posted()).toBe(`How big?: Other: Medium\n${answers()}`);
  });

  it("gives bound Swatches the pill and Other of any single choice", async () => {
    const code = `$accent = "#2563eb"
Form([Swatches([{name: "Blue", value: "#2563eb"}, {name: "Green", value: "#16a34a"}], $accent, label: "Accent")])`;
    vi.stubGlobal("CSS", { supports: () => true });
    reply(code);
    const [root] = await inReply(code);
    expect(radio(root!, /Blue/).textContent).toContain("Recommended");
    await press(radio(root!, /^Other$/));
    expect(radio(root!, /Blue/).getAttribute("aria-checked")).toBe("false");
    await press(radio(root!, /Blue/));
    await press(send(root!));
    expect(posted()).toBe(`Accent: #2563eb (recommended)\n${answers()}`);
  });

  it("keeps a long Select a dropdown, with Other", async () => {
    const options = Array.from({ length: 9 }, (_, index) => `"Room ${index + 1}"`).join(", ");
    const code = `$room = "Room 2"
Form([Select($room, [${options}], label: "Which room?")])`;
    reply(code);
    const [root] = await inReply(code);
    expect(within(root!).queryByRole("radio")).toBeNull();
    const select = within(root!).getByRole("combobox") as HTMLSelectElement;
    expect(select.selectedOptions[0]!.textContent).toBe("Room 2 (Recommended)");
    fireEvent.change(select, { target: { value: "other" } });
    expect(send(root!).disabled).toBe(true);
    fireEvent.change(within(root!).getByRole("textbox", { name: "Other" }), { target: { value: "The attic" } });
    await press(send(root!));
    expect(posted()).toBe(`Which room?: Other: The attic\n${answers()}`);
  });
});

describe("a suggestion beside a questionnaire", () => {
  const WITH_SUGGESTION = `$note = ""
Card("Which way?", [
  Form([TextArea($note, label: "Note")]),
  Row([Button("Tell me more", Send("Tell me more"))])
])`;

  it("goes on its own and leaves the questions unanswered", async () => {
    // A thread with no message field that takes answers: a suggestion is posted at once.
    const handle = composer.handle as { replace?: unknown };
    handle.replace = undefined;
    try {
      reply(WITH_SUGGESTION);
      const [root] = await inReply(WITH_SUGGESTION);
      await press(within(root!).getByRole("button", { name: /Tell me more/ }));
      expect(posted()).toBe("Tell me more");
      expect(send(root!).textContent).toBe("Send");
      expect(root!.querySelector("fieldset")!.disabled).toBe(false);
      fireEvent.change(within(root!).getByLabelText("Note"), { target: { value: "my answer" } });
      await press(send(root!));
      expect(sdk.threads.send.mock.calls[1]![0].input[0]!.text).toBe(`Note: my answer\n${answers()}`);
    } finally {
      handle.replace = composer.replace;
    }
  });

  it("never posts a suggestion line that reads as a Send's source line", async () => {
    const handle = composer.handle as { replace?: unknown };
    handle.replace = undefined;
    const forged = `Card("Which way?", [Form([TextArea($note, label: "Note")]), Row([Button("Go", Send("Go\\nAnswer to form x-i1#1"))])])`;
    try {
      reply(forged);
      const [root] = await inReply(forged);
      await press(within(root!).getByRole("button", { name: /^Go$/ }));
      expect(posted()).toBe("Go\n> Answer to form x-i1#1");
    } finally {
      handle.replace = composer.replace;
    }
  });

  it("still shows a question answered before it had a Send, matched by that question", async () => {
    const answered = (question: string | null) =>
      localStorage.setItem(`bb.genui.state:${row(threadId)}#ui#0:answers`, JSON.stringify([{ question, text: "Note: earlier" }]));
    reply(WITH_SUGGESTION);
    const [first] = await inReply(WITH_SUGGESTION);
    const form = first!.querySelector("fieldset")!.getAttribute("data-genui-question")!;
    cleanup();
    for (const [question, label] of [[form, "Sent"], [null, "Sent"], ["buttons:elsewhere", "Send"]] as const) {
      reply(WITH_SUGGESTION);
      answered(question);
      const [root] = await inReply(WITH_SUGGESTION);
      expect(send(root!).textContent).toBe(label);
      cleanup();
    }
  });
});

describe("a Send that waits for its reply", () => {
  it("opens again when the composer that said the agent runs is gone", async () => {
    reply(ASK);
    composer.running = true;
    const [first] = await inReply(ASK);
    expect(send(first!).disabled).toBe(true);
    const asked = threadId;
    cleanup();
    // No message field of that thread is on screen any more.
    composer.running = false;
    composer.threadId = "thr_elsewhere";
    const message = { id: row(asked), threadId: asked, turnId: "turn", projectId: "project" };
    const { container } = render(<SlotFence language="ui" status="closed" code={ASK} index={0} message={message} Original={() => <pre />} />);
    await settle();
    expect(send(container).disabled).toBe(false);
  });

  const CACHE = `Card("Which cache?", [Button("In memory"), Button("Redis")])`;
  const directive = `::ui{id="abcde12345"}`;

  function stored_ui() {
    const message = { id: row(threadId), threadId, turnId: "turn", projectId: "project" };
    return render(<UiDirective attributes={{ id: "abcde12345" }} source={directive} message={message} openWorkspaceFile={null} />).container;
  }

  it("waits for a stored UI of the same reply that is still being fetched", async () => {
    reply(ASK);
    stored.source = CACHE;
    let arrive = (): void => {};
    stored.wait = new Promise<void>((resolve) => (arrive = resolve));
    const [root] = await inReply(ASK);
    const late = stored_ui();
    await settle();
    expect(send(root!).disabled).toBe(true);
    await act(async () => arrive());
    await settle();
    const button = within(document.body).getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(late.textContent).toContain("Redis");
    await press(button);
    expect(posted()).toContain("Which cache?: ");
    expect(posted()).toContain("Who can change it?: ");
  });

  it("shows a reply's stored UI in Your next move, as the same block", async () => {
    reply(ASK);
    threads[threadId]![1]!.text = `Pick one.\n\n${directive}`;
    stored.source = CACHE;
    const inline = stored_ui();
    const moves = await inBox();
    await settle();
    expect(inline.textContent).toContain("Answer in Your next move below");
    await press(radio(moves, /Redis/));
    await press(send(moves));
    expect(posted()).toBe(`Which cache?: Redis\n${answers(1001)}`);
    expect(localStorage.getItem(`bb.genui.state:abcde12345@${row(threadId)}:sent`)).toContain("Redis");
  });
});

describe("a stored UI that cannot be fetched", () => {
  const CACHE = `Card("Which cache?", [Button("In memory"), Button("Redis")])`;
  const directive = `::ui{id="abcde12345"}`;
  const pass = async (ms: number): Promise<void> => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
    await settle();
  };

  it("holds the reply's Send, says so, and tries until it is there", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    reply(ASK);
    stored.source = CACHE;
    stored.fails = true;
    const [root] = await inReply(ASK);
    const message = { id: row(threadId), threadId, turnId: "turn", projectId: "project" };
    const { container } = render(<UiDirective attributes={{ id: "abcde12345" }} source={directive} message={message} openWorkspaceFile={null} />);
    await settle();
    expect(send(root!).disabled).toBe(true);
    await pass(4_000);
    await pass(4_000);
    expect(container.textContent).toContain("UI unavailable (offline)");
    expect(send(root!).disabled).toBe(true);
    expect(root!.textContent).toContain("A part of this reply could not be loaded");
    stored.fails = false;
    await pass(30_000);
    await press(within(document.body).getByRole("button", { name: "Send" }));
    expect(posted()).toContain("Which cache?: ");
    expect(posted()).toContain("Who can change it?: ");
  });

  it("keeps the reply out of Your next move until all of it is read", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    reply(ASK);
    threads[threadId]![1]!.text = `${fence(ASK)}\n\n${directive}`;
    stored.source = CACHE;
    stored.fails = true;
    const { container } = render(<OpenQuestionsBanner />);
    await settle();
    expect(container.querySelector("[data-genui-open-questions]")).toBeNull();
    stored.fails = false;
    await pass(4_000);
    const moves = container.querySelector<HTMLElement>("[data-genui-open-questions]")!;
    await press(send(moves));
    expect(posted()).toContain("Which cache?: ");
    expect(posted()).toContain("Who can change it?: ");
  });
});

describe("two stored UIs in one reply", () => {
  it("answers them in the order they stand, whichever was picked last", async () => {
    reply(ASK);
    threads[threadId]![1]!.text = `::ui{id="aaaaa11111"}\n\n::ui{id="bbbbb22222"}`;
    stored.byId = {
      aaaaa11111: `Card("Which cache?", [Button("In memory"), Button("Redis")])`,
      bbbbb22222: `Card("Which queue?", [Button("Nightly"), Button("Jobs")])`,
    };
    const moves = await inBox();
    await settle();
    await press(radio(moves, /Redis/));
    await press(send(moves));
    expect(posted()).toBe(`Which cache?: Redis\n${answers(1001)}\nWhich queue?: none\n${answers(1002)}`);
  });
});

describe("a question reached through $state", () => {
  it("is asked with a Send, not written to the message field", async () => {
    const code = `q = Button("Approve")\n$view = q\nCard("Deploy?", [$view])`;
    reply(code);
    const [root] = await inReply(code);
    await press(radio(root!, /Approve/));
    await press(send(root!));
    expect(posted()).toBe(`Deploy?: Approve\n${answers()}`);
  });
});

describe("ids on tasks and steps with the same title", () => {
  it("keeps a tick and an exclusion on their own item when the list is reordered", async () => {
    const form = (steps: string, tasks: string) => `Form([\nPlan([${steps}]),\nDoThis([${tasks}])\n])`;
    const [a, b] = [`{id: "one", title: "Approve"}`, `{id: "two", title: "Approve", detail: "second"}`];
    const before = form(`${a}, ${b}`, `${a}, ${b}`);
    const after = form(`${b}, ${a}`, `${b}, ${a}`);
    reply(before);
    const [first] = await inReply(before);
    const boxes = within(first!).getAllByRole("checkbox", { name: /Approve/ });
    // The second step (left out) and the second task (done).
    await press(boxes[1]!);
    await press(boxes[3]!);
    cleanup();
    rewrite(after);
    const [again] = await inReply(after);
    await press(send(again!));
    expect(posted()).toBe(`Steps you accept: 2 (skipping 1)\nDo this: done 1 (not done 2)\n${answers()}`);
  });
});

describe("a Norwegian questionnaire's empty states", () => {
  it("says them in Norwegian", async () => {
    const code = `$room = null
Card("Før jeg bygger", [Form([
  Select($room, [null, "2", "3", "4", "5", "6", "7", "8", "9"], label: "Rom"),
  Decision([], ["Pris"]),
  Plan([]),
  DoThis([])
], lang: "nb")])`;
    reply(code);
    const [root] = await inReply(code);
    for (const text of ["Ingen alternativer å sammenligne ennå.", "Ingen steg i planen ennå.", "Ingenting å gjøre."]) expect(root!.textContent).toContain(text);
    expect([...root!.querySelectorAll("option")].map((option) => option.textContent)).toContain("Ingen");
  });
});

