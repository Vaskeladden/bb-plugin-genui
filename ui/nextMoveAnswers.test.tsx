// @vitest-environment jsdom
// What "Your next move" adds around a questionnaire: the line naming a
// background copy's report, long text in full, and folding. Sending itself is
// covered in questionnaire.test.tsx. Each test has its own thread: answers
// sent are remembered per block.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyOrigin, OpenQuestionsBanner } from "./OpenQuestions";

const { sdk, rpc, threads, reports, composer } = vi.hoisted(() => {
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
  const composer = { threadId: "", handle: { get scope() { return { kind: "thread", threadId: composer.threadId }; }, isRunning: false } };
  return { sdk, rpc, threads, reports, composer };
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
  composer.threadId = threadId;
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
/** The box's one Send, under every question. */
const send = (): HTMLElement | null => box().querySelector<HTMLElement>("[data-genui-send] button");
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
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("a background copy's report", () => {
  it("puts the report's line above the answers", async () => {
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
    await click(control("Wait"));
    await click(control("Stay quiet"));
    expect(sdk.threads.send).not.toHaveBeenCalled();
    await click(send());
    const [text, ...rest] = sentTexts();
    expect(rest).toEqual([]);
    expect(text!.split("\n")[0]).toBe(copyOrigin(reports[threadId]!));
    expect(text).toContain("Wait");
    expect(text).toContain("Stay quiet");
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
    // The row shows "Merge now" with the why under it; the message keeps the whole label.
    await click(control(`Merge now${LONG}`));
    await click(send());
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
    expect(send()).toBeNull();
  });
});
