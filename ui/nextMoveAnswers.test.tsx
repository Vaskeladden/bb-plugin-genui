// @vitest-environment jsdom
// Answering in "Your next move", with BB's message field on screen: one
// question sends on the pick; several are staged in the message and the
// box's Send sends them in one message, so no answer is lost. Each test has
// its own thread: answers sent are remembered per thread for the page.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyOrigin, OpenQuestionsBanner } from "./OpenQuestions";

const { sdk, rpc, threads, reports, field } = vi.hoisted(() => {
  type Row = { id: string; role: "assistant" | "user"; text: string };
  const threads: Record<string, Row[]> = {};
  const reports: Record<string, { copyId: string; at: number; text: string }> = {};
  const sdk = {
    subscribe: () => () => {},
    threads: {
      send: vi.fn((_input: { threadId: string; input: { text: string }[] }) => Promise.resolve()),
      conversationOutline: ({ threadId }: { threadId: string }) =>
        Promise.resolve({ items: (threads[threadId] ?? []).map(({ id, role, text }) => ({ id, role, preview: text.slice(0, 200) })) }),
      timeline: vi.fn(({ threadId }: { threadId: string }) =>
        Promise.resolve({ rows: (threads[threadId] ?? []).map((row) => ({ ...row, kind: "conversation" })), timelinePage: { olderCursor: null } }),
      ),
    },
  };
  const rpc = { call: (_method: string, { threadId }: { threadId: string }) => Promise.resolve(reports[threadId] ?? null) };
  /** The thread's message field, as BB's composer: answers are written into its draft; submit sends the draft. */
  const field = {
    threadId: "",
    text: "",
    submitted: [] as string[],
    failSubmit: null as string | null,
    submittedListeners: new Set<() => void>(),
    composer: null as unknown,
  };
  field.composer = {
    get scope() {
      return { kind: "thread", threadId: field.threadId };
    },
    get key() {
      return `thread:${field.threadId}`;
    },
    isRunning: false,
    isSubmitting: false,
    get draft() {
      return { text: field.text, mentions: [], attachments: [] };
    },
    get text() {
      return field.text;
    },
    get isEmpty() {
      return field.text.trim() === "";
    },
    replace(next: unknown) {
      const current = { text: field.text, mentions: [], attachments: [] };
      const result = (typeof next === "function" ? next(current) : next) as { text: string };
      field.text = result.text;
    },
    insert() {},
    focus() {},
    onSubmitted(listener: () => void) {
      field.submittedListeners.add(listener);
      return () => field.submittedListeners.delete(listener);
    },
    submit: vi.fn(async () => {
      if (field.failSubmit !== null) throw new Error(field.failSubmit);
      if (field.text.trim() === "") throw new Error("Nothing to send");
      field.submitted.push(field.text);
      field.text = "";
      for (const listener of [...field.submittedListeners]) listener();
    }),
  };
  return { sdk, rpc, threads, reports, field };
});

vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  useComposer: () => field.composer,
  useComposers: () => [field.composer],
  useSdk: () => sdk,
  useBbNavigate: () => ({}),
  useRpc: () => rpc,
  useRealtime: () => {},
  useSettings: () => ({ values: { animations: false }, isLoading: false }),
  experimental_Icon: () => <span aria-hidden="true" />,
  Markdown: ({ content }: { content: string }) => <p>{content}</p>,
}));

const toastError = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({ toast: { error: toastError, success: vi.fn() } }));

let container: HTMLDivElement;
let root: Root;
let count = 0;

/** A new thread whose newest reply is `reply` (its ```ui blocks as given), shown in the box. */
async function ask(reply: string): Promise<string> {
  const threadId = `thr_box${++count}`;
  threads[threadId] = [
    { id: `${threadId}:user-seed:1`, role: "user", text: "What next?" },
    { id: `${threadId}:assistant:1`, role: "assistant", text: reply },
  ];
  await open(threadId);
  return threadId;
}

async function open(threadId: string): Promise<void> {
  field.threadId = threadId;
  await act(async () => {
    root.render(<OpenQuestionsBanner key={threadId} />);
  });
  for (let turn = 0; turn < 5; turn++) await act(async () => {});
}

const ui = (code: string): string => "```ui\n" + code + "\n```";

const box = (): HTMLElement => {
  const found = container.querySelector<HTMLElement>("[data-genui-open-questions]");
  if (found === null) throw new Error("Your next move is not shown");
  return found;
};
const heading = (): string => box().querySelector("button")?.textContent ?? "";
/** What a control says, without the row number before it (aria-hidden). */
function labelOf(element: Element): string {
  const copy = element.cloneNode(true) as Element;
  for (const hidden of copy.querySelectorAll('[aria-hidden="true"]')) hidden.remove();
  return copy.textContent?.trim() ?? "";
}
/** A control in the box by its label. */
function control(label: string): HTMLElement {
  const found = [...box().querySelectorAll<HTMLElement>("button")].find((element) => labelOf(element) === label);
  if (found === undefined) throw new Error(`No control "${label}" in the box`);
  return found;
}
const has = (label: string): boolean => [...box().querySelectorAll("button")].some((button) => labelOf(button) === label);
/** The box's own Send, under every question. */
const sendAll = (): HTMLButtonElement | null => box().querySelector<HTMLButtonElement>("[data-genui-send-all] button");
const footer = (): string => box().querySelector("[data-genui-send-all]")?.textContent ?? "";
async function click(element: Element | null): Promise<void> {
  if (element === null) throw new Error("Nothing to click");
  await act(async () => (element as HTMLElement).click());
}
const sentTexts = (): string[] => sdk.threads.send.mock.calls.map(([call]) => call.input.map((part) => part.text).join(""));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  localStorage.clear();
  sdk.threads.send.mockClear();
  toastError.mockClear();
  field.text = "";
  field.submitted = [];
  field.failSubmit = null;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("one question in the box: the pick is the message", () => {
  it("sends a button's label at once, and nothing goes into the message field", async () => {
    const thread = await ask(ui('Card("Cache size", [Button("Small"), Button("Large")])'));
    expect(heading()).toContain("Sends when you pick");
    expect(sendAll()).toBeNull();
    await click(control("Large"));
    expect(sdk.threads.send).toHaveBeenCalledTimes(1);
    expect(sdk.threads.send).toHaveBeenCalledWith(expect.objectContaining({ threadId: thread, mode: "queue-if-active" }));
    expect(sentTexts()).toEqual(["Large"]);
    expect(field.text).toBe("");
  });

  it("sends a plan's Go from its title line, with the steps kept", async () => {
    await ask(ui('Card("Path forward", [Plan([{title: "Merge it"}, {title: "Archive the helper"}])])'));
    const go = control("Go");
    // On the title line: the row that holds the Card's title.
    expect(box().querySelector("h3")?.parentElement?.parentElement?.contains(go)).toBe(true);
    await click(go);
    expect(sentTexts()).toEqual(["Go ahead with the plan."]);
  });

  it("says which steps are skipped when the user unticks one", async () => {
    await ask(ui('Card("Path forward", [Plan([{title: "Merge it"}, {title: "Archive the helper"}])])'));
    await click(control("Archive the helper"));
    await click(control("Go with 1"));
    expect(sentTexts()).toEqual(["Go ahead with step 1. Skip 2 (Archive the helper)."]);
  });

  it("keeps Go beside the plan's total when there is one", async () => {
    await ask(ui('Card("Path forward", [Plan([{title: "Merge it", estimate: "1h"}, {title: "Archive the helper", estimate: "2h"}])])'));
    const go = control("Go");
    expect(box().querySelector("h3")?.parentElement?.parentElement?.contains(go)).toBe(false);
    expect(go.closest("[data-genui-question]")?.textContent).toContain("3 h in total");
    await click(go);
    expect(sentTexts()).toEqual(["Go ahead with the plan."]);
  });

  it("shows and sends a plan in a Card without a title", async () => {
    await ask(ui('Card("", [Plan([{title: "Merge it"}])])'));
    await click(control("Go"));
    expect(sentTexts()).toEqual(["Go ahead with the plan."]);
  });

  it("sends a Form's answers together with its own Send", async () => {
    await ask(
      ui(`$size = ""
$extras = []
Card("Before I start", [Form([
  Radio($size, ["Small", "Large"], label: "Size"),
  Checklist($extras, ["Logs", "Tests"], label: "Extras")
])])`),
    );
    expect(heading()).toContain("Sends when you pick");
    await click(control("Large"));
    await click(control("Tests"));
    expect(sdk.threads.send).not.toHaveBeenCalled();
    await click(control("Send"));
    expect(sentTexts()).toHaveLength(1);
    expect(sentTexts()[0]).toContain("Size: Large");
    expect(sentTexts()[0]).toContain("Extras: Tests");
  });

  it("puts the report's line above an answer to a background copy's report", async () => {
    const threadId = `thr_box${++count}`;
    threads[threadId] = [
      { id: `${threadId}:user-seed:1`, role: "user", text: "Status?" },
      { id: `${threadId}:assistant:1`, role: "assistant", text: "Working on it." },
    ];
    reports[threadId] = { copyId: "thr_copy9", at: Date.UTC(2026, 10, 30, 9, 15), text: ui('Card("Ship it?", [Button("shipit · merge"), Button("Wait")])') };
    await open(threadId);
    await click(control("Wait"));
    expect(sentTexts()).toEqual([`${copyOrigin(reports[threadId]!)}\nWait`]);
  });
});

describe("several questions in the box: answer each, then send once", () => {
  const FORM_AND_PLAN = ui(`$size = ""
Card("Next", [
  Form([Radio($size, ["Small", "Large"], label: "Size")]),
  Plan([{title: "Merge it"}, {title: "Archive the helper"}])
])`);

  it("stages a Form's pick and a plan's Go without sending either, then sends both in one message", async () => {
    await ask(FORM_AND_PLAN);
    expect(heading()).toContain("Pick each, then send");
    // The Form has no Send of its own: the box's Send sends everything.
    expect([...box().querySelectorAll("button")].filter((button) => button.textContent?.trim() === "Send")).toHaveLength(1);
    expect(sendAll()?.disabled).toBe(true);
    expect(footer()).toContain("Nothing picked yet");

    await click(control("Large"));
    expect(sdk.threads.send).not.toHaveBeenCalled();
    expect(footer()).toContain("1 of 2 answered");
    expect(field.text).toContain("Size: Large");

    await click(control("Go"));
    expect(sdk.threads.send).not.toHaveBeenCalled();
    expect(footer()).toContain("2 of 2 answered");
    expect(field.text).toContain("Go ahead with the plan.");
    // The other question is still there to answer.
    expect(control("Small")).toBeTruthy();

    await click(sendAll());
    expect(sdk.threads.send).not.toHaveBeenCalled();
    expect(field.submitted).toHaveLength(1);
    expect(field.submitted[0]).toContain("Size: Large");
    expect(field.submitted[0]).toContain("Go ahead with the plan.");
    expect(field.text).toBe("");
  });

  it("sends what is answered when the user sends before answering everything", async () => {
    await ask(FORM_AND_PLAN);
    await click(control("Go"));
    expect(footer()).toContain("1 of 2 answered");
    await click(sendAll());
    expect(field.submitted).toEqual([expect.stringContaining("Go ahead with the plan.")]);
    expect(field.submitted[0]).not.toContain("Size:");
  });

  it("takes an answer back out when the user presses it again", async () => {
    await ask(ui('Card("Two things", [Text("Cache?"), Button("Memory"), Button("Redis"), Text("Region?"), Button("Oslo"), Button("Stockholm")])'));
    expect(heading()).toContain("Pick each, then send");
    await click(control("Redis"));
    await click(control("Oslo"));
    expect(footer()).toContain("2 of 2 answered");
    await click(control("Redis"));
    expect(footer()).toContain("1 of 2 answered");
    expect(field.text).not.toContain("Redis");
    await click(control("Memory"));
    await click(sendAll());
    expect(sdk.threads.send).not.toHaveBeenCalled();
    expect(field.submitted).toHaveLength(1);
    expect(field.submitted[0]).toContain("Memory");
    expect(field.submitted[0]).toContain("Oslo");
    expect(field.submitted[0]).not.toContain("Redis");
  });

  it("collects answers across two blocks of the reply", async () => {
    await ask(`First:\n\n${ui('Card("Cache", [Button("Memory"), Button("Redis")])')}\n\nThen:\n\n${ui('Card("Region", [Button("Oslo"), Button("Stockholm")])')}`);
    expect(heading()).toContain("Pick each, then send");
    await click(control("Redis"));
    await click(control("Stockholm"));
    expect(sdk.threads.send).not.toHaveBeenCalled();
    await click(sendAll());
    expect(field.submitted).toHaveLength(1);
    expect(field.submitted[0]).toContain("Redis");
    expect(field.submitted[0]).toContain("Stockholm");
  });

  it("switches a pick within one question instead of adding a second answer", async () => {
    await ask(FORM_AND_PLAN);
    await click(control("Small"));
    await click(control("Large"));
    expect(footer()).toContain("1 of 2 answered");
    expect(field.text).toContain("Size: Large");
    expect(field.text).not.toContain("Size: Small");
  });

  it("keeps every answer staged when the send fails, and says why", async () => {
    await ask(FORM_AND_PLAN);
    await click(control("Large"));
    await click(control("Go"));
    field.failSubmit = "Uploads still running";
    await click(sendAll());
    expect(toastError).toHaveBeenCalledWith("Uploads still running");
    expect(footer()).toContain("2 of 2 answered");
    expect(field.text).toContain("Size: Large");
    expect(field.text).toContain("Go ahead with the plan.");
    expect(sendAll()?.disabled).toBe(false);
  });

  it("shows the sent answers once the message is sent", async () => {
    await ask(FORM_AND_PLAN);
    await click(control("Large"));
    await click(control("Go"));
    await click(sendAll());
    expect(box().textContent).toContain("Sent");
    expect(has("Go")).toBe(false);
  });

  it("puts the report's line above answers to a background copy's report", async () => {
    const threadId = `thr_box${++count}`;
    threads[threadId] = [
      { id: `${threadId}:user-seed:1`, role: "user", text: "Status?" },
      { id: `${threadId}:assistant:1`, role: "assistant", text: "Working on it." },
    ];
    reports[threadId] = {
      copyId: "thr_copy7",
      at: Date.UTC(2026, 10, 30, 9, 15),
      text: ui('Card("Two things", [Text("Ship?"), Button("Ship it"), Button("Wait"), Text("Notify?"), Button("Tell them"), Button("Stay quiet")])'),
    };
    await open(threadId);
    expect(heading()).toContain("Pick each, then send");
    await click(control("Wait"));
    await click(control("Stay quiet"));
    await click(sendAll());
    expect(field.submitted).toHaveLength(1);
    expect(field.submitted[0]).toContain("bb thread output thr_copy7");
    expect(field.submitted[0]).toContain("Wait");
    expect(field.submitted[0]).toContain("Stay quiet");
  });
});

describe("long text", () => {
  /** Classes that cut text off: a clamp to N lines, or a one-line ellipsis. */
  const CROPS = /(^|\s)(line-clamp-\d+|truncate|text-ellipsis)(\s|$)/;
  const cropped = (element: Element): Element[] => [element, ...element.querySelectorAll("*")].filter((node) => CROPS.test(node.getAttribute("class") ?? ""));
  const LONG = "A missing restart check means a running app can start a fix thread too early, before the first one has written anything, and then both write the same file";

  it("shows every option, step and title in full, over as many lines as it takes", async () => {
    await ask(
      ui(`$size = ""
$extras = []
Card("The last two small gaps after the merge, which neither blocks the release", [
  Plan([{title: "Do not start a fix while someone is still editing", detail: "${LONG}"}, {title: "A restart check does not erase an error", detail: "${LONG}"}]),
  Form([Radio($size, ["Small · ${LONG}", "Large"], label: "Size"), Checklist($extras, ["Logs · ${LONG}", "Tests"], label: "Extras")]),
  Button("Merge now · ${LONG}"), Button("Wait")
])`),
    );
    const rows = [...box().querySelectorAll('[role="checkbox"], [role="radio"], button[title]')];
    expect(rows.length).toBeGreaterThanOrEqual(7);
    for (const row of rows) expect(cropped(row)).toEqual([]);
    expect(cropped(box().querySelector("h3")!)).toEqual([]);
    expect(box().textContent).toContain(LONG);
  });

  it("shows a long sent answer in full", async () => {
    await ask(ui(`Card("Pick", [Button("Merge now · ${LONG}"), Button("Wait")])`));
    await click(control(`Merge now · ${LONG}`));
    // The other choices fade out first, then the sent line takes their place.
    await act(async () => new Promise((resolve) => setTimeout(resolve, 250)));
    const sent = box().querySelector('[role="status"]');
    expect(sent?.textContent).toContain(LONG);
    expect(cropped(sent!)).toEqual([]);
  });
});

describe("folded", () => {
  it("shows no block and no Send while folded", async () => {
    await ask(`${ui('Card("Cache", [Button("Memory"), Button("Redis")])')}\n\n${ui('Card("Region", [Button("Oslo"), Button("Stockholm")])')}`);
    await click(box().querySelector("button"));
    expect(heading()).toContain("2 questions wait");
    expect(box().querySelector('[data-genui-renderer="composer"]')).toBeNull();
    expect(sendAll()).toBeNull();
  });
});
