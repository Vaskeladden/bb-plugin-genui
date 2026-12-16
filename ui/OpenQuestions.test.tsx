// @vitest-environment jsdom
// "Your next move" above the message field: the newest unanswered question is
// shown there as the same block, also when a machine message pushed it up the
// thread; the reply's copy folds to a pointer. A question the user answered,
// or one in a message still being written, is not shown.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyOrigin, OpenQuestionsBanner, questionBlocks } from "./OpenQuestions";
import { isMachineMessage } from "./supersession";
import { useInNextMove } from "./nextMove";

const ASK = '```ui\nCard("Caching", [Button("Use in memory"), Button("Use Redis")])\n```';
const REPORT = '```ui\nCard("Result", [Metric("Tests", "494")])\n```';

const { sdk, rpc, scope } = vi.hoisted(() => {
  type Row = { id: string; role: "assistant" | "user"; text: string };
  const user = (thread: string, seq: number, text: string): Row => ({ id: `${thread}:user-seed:${seq}`, role: "user", text });
  const reply = (thread: string, n: number, text: string): Row => ({ id: `${thread}:assistant:${n}`, role: "assistant", text });
  const ask = '```ui\nCard("Caching", [Button("Use in memory"), Button("Use Redis")])\n```';
  const report = '```ui\nCard("Result", [Metric("Tests", "494")])\n```';
  const threads: Record<string, Row[]> = {
    // The question is the newest turn: it stands above the message field already.
    newest: [user("newest", 1, "Plan the cache"), reply("newest", 1, `Which one?\n\n${ask}`)],
    // A CI result arrived after the question.
    pushed: [user("pushed", 1, "Plan the cache"), reply("pushed", 1, `Which one?\n\n${ask}`), user("pushed", 5, "[ci watcher] CI is green on #12"), reply("pushed", 2, "Noted.")],
    // The user wrote after the machine message.
    answered: [
      user("answered", 1, "Plan the cache"),
      reply("answered", 1, `Which one?\n\n${ask}`),
      user("answered", 5, "[ci watcher] CI is green on #12"),
      reply("answered", 2, "Noted."),
      user("answered", 9, "Use Redis"),
    ],
    // Asked twice without an answer: the later question is the one that stands.
    twice: [
      user("twice", 1, "Plan the cache"),
      reply("twice", 1, `Which one?\n\n${ask}`),
      user("twice", 5, "[ci watcher] CI is green on #12"),
      reply("twice", 2, 'Still open:\n\n```ui\nCard("Cache size", [Button("Small"), Button("Large")])\n```'),
      user("twice", 9, "[bb message from thread:thr_b] done"),
      reply("twice", 3, "Thanks."),
    ],
    // What was pushed up asks nothing.
    report: [user("report", 1, "Run the tests"), reply("report", 1, `Done.\n\n${report}`), user("report", 5, "[run watcher] The deploy finished"), reply("report", 2, "Good.")],
  };
  const sdk = {
    subscribe: () => () => {},
    threads: {
      send: vi.fn(() => Promise.resolve()),
      conversationOutline: ({ threadId }: { threadId: string }) =>
        Promise.resolve({ items: (threads[threadId] ?? []).map(({ id, role, text }) => ({ id, role, preview: text.slice(0, 200) })) }),
      // As BB pages it: the newest page holds the newest turn only; the pages before it, the turns asked for.
      timeline: vi.fn(({ threadId, beforeAnchorId }: { threadId: string; beforeAnchorId?: string }) => {
        const rows = (threads[threadId] ?? []).map((row) => ({ ...row, kind: "conversation" }));
        const newest = rows.map((row) => row.role).lastIndexOf("user");
        return Promise.resolve(
          beforeAnchorId === undefined
            ? { rows: rows.slice(newest), timelinePage: { olderCursor: newest > 0 ? { anchorId: "older", anchorSeq: 4 } : null } }
            : { rows: rows.slice(0, newest), timelinePage: { olderCursor: null } },
        );
      }),
    },
  };
  // Reports a background Status copy wrote, by the thread it copies.
  const reports: Record<string, { copyId: string; at: number; text: string }> = {
    copied: { copyId: "thr_copy1", at: Date.UTC(2026, 10, 26, 21, 40), text: '**Goal:** Ship\n\n```ui\nCard("Ship it?", [Button("shipit · merge"), Button("Wait")])\n```' },
  };
  threads.plan = [user("plan", 1, "What next?"), reply("plan", 1, 'Two steps:\n\n```ui\nCard("Path forward", [Plan([{title: "Merge it"}, {title: "Archive the helper", detail: "its work is merged"}])])\n```')];
  threads.copied = [user("copied", 1, "Plan the cache"), reply("copied", 1, `Which one?\n\n${ask}`)];
  // One client, as BB hands out: a new one per render would read again on every render.
  const rpc = { call: (_method: string, { threadId }: { threadId: string }) => Promise.resolve(reports[threadId] ?? null) };
  return { sdk, rpc, reports, scope: { current: { kind: "thread", threadId: "pushed" } as { kind: string; threadId?: string }, running: false, animations: false } };
});

vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  useComposer: () => ({ scope: scope.current, isRunning: scope.running }),
  useComposers: () => [],
  useSdk: () => sdk,
  useBbNavigate: () => ({}),
  useRpc: () => rpc,
  useRealtime: () => {},
  useSettings: () => ({ values: { animations: scope.animations }, isLoading: false }),
  experimental_Icon: () => <span aria-hidden="true" />,
}));

let container: HTMLDivElement;
let root: Root;

async function show(threadId: string | null, running = false): Promise<void> {
  scope.current = threadId === null ? { kind: "new-thread" } : { kind: "thread", threadId };
  scope.running = running;
  await act(async () => {
    root.render(<OpenQuestionsBanner key={threadId} />);
  });
  // The outline, then the timeline's pages, then the blocks.
  for (let turn = 0; turn < 5; turn++) await act(async () => {});
}

/** An option's label: a row in the box shows its number before it (aria-hidden), and carries the label as its title. */
const optionLabel = (button: Element): string | null => button.getAttribute("title") ?? button.textContent;

const banner = (): HTMLElement | null => container.querySelector("[data-genui-open-questions]");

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
  sdk.threads.timeline.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("questionBlocks", () => {
  it("keeps the blocks that ask, with the index BB gives them among the reply's ui blocks", () => {
    expect(questionBlocks("m1", `Results first.\n\n${REPORT}\n\nThen:\n\n${ASK}`)).toEqual([
      { messageId: "m1", index: 1, place: 1, code: 'Card("Caching", [Button("Use in memory"), Button("Use Redis")])' },
    ]);
  });

  it("keys a block after a quoted ```ui by BB's renderer index, as the reply does, and names it by its findFences place", () => {
    const text = `> \`\`\`ui\n> Text("quoted")\n> \`\`\`\n\n${ASK}`;
    expect(questionBlocks("m1", text)).toEqual([{ messageId: "m1", index: 1, place: 0, code: 'Card("Caching", [Button("Use in memory"), Button("Use Redis")])' }]);
  });

  it("finds nothing in prose, in other code, or in a block that does not compile", () => {
    expect(questionBlocks("m1", "Which one, memory or Redis?\n\n```ts\nButton('x')\n```\n\n```ui\nCard(\n```")).toEqual([]);
  });
});

describe("copyOrigin", () => {
  it("tells the agent which report an answer is for, and is not taken for a machine message", () => {
    const line = copyOrigin({ copyId: "thr_copy1", at: Date.UTC(2026, 10, 26, 21, 40) });
    expect(line).toBe("Answering the status report a background copy of you wrote at 21:40 UTC, which is not in your history. Read it first: `bb thread output thr_copy1`");
    expect(isMachineMessage(`${line}\nshipit · merge`)).toBe(false);
  });
});

describe("OpenQuestionsBanner", () => {
  it("shows a question a machine message pushed up the thread, as the reply's own block", async () => {
    await show("pushed");
    expect(banner()?.textContent).toContain("Your next move");
    expect([...container.querySelectorAll("button")].map(optionLabel)).toEqual(expect.arrayContaining(["Use in memory", "Use Redis"]));
    expect(container.querySelector('[data-genui-renderer="composer"] button:disabled')).toBeNull();
    expect(sdk.threads.timeline).toHaveBeenCalledTimes(2);
    expect(sdk.threads.timeline).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: "pushed", segmentLimit: "2", beforeAnchorId: "older", beforeAnchorSeq: "4" }));
  });

  it("shows only the newest reply that asks", async () => {
    await show("twice");
    const labels = [...container.querySelectorAll('[data-genui-renderer="composer"] button')].map(optionLabel);
    expect(labels).toEqual(expect.arrayContaining(["Small", "Large"]));
    expect(labels).not.toContain("Use Redis");
  });

  it("shows the newest turn's question once the turn has finished", async () => {
    await show("newest");
    const labels = [...container.querySelectorAll('[data-genui-renderer="composer"] button')].map(optionLabel);
    expect(labels).toEqual(expect.arrayContaining(["Use in memory", "Use Redis"]));
  });

  it("checks the tail but never shows a message that is still streaming", async () => {
    await show("newest", true);
    expect(banner()).toBeNull();
    expect(sdk.threads.timeline).toHaveBeenCalledTimes(1);
  });

  it("tells the reply's copy that it is answered in the box, until the box folds", async () => {
    let inBox: boolean | null = null;
    function Probe(): null {
      inBox = useInNextMove("newest:assistant:1", 0);
      return null;
    }
    const probe = createRoot(document.createElement("div"));
    act(() => probe.render(<Probe />));
    await show("newest");
    expect(inBox).toBe(true);
    act(() => banner()?.querySelector("button")?.click());
    expect(inBox).toBe(false);
    act(() => probe.unmount());
  });

  it("slides open when a turn ends with a question, and holds still when the thread opens with one", async () => {
    scope.animations = true;
    const animate = vi.fn((_keyframes?: unknown) => ({ cancel() {} }));
    Object.defineProperty(Element.prototype, "animate", { configurable: true, value: animate });
    const rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ height: 120, top: 0, bottom: 120 } as DOMRect);
    const opened = () => animate.mock.calls.filter(([keyframes]) => (keyframes as unknown as Keyframe[])[0]?.height === "0px").length;
    try {
      await show("newest");
      expect(banner()).not.toBeNull();
      expect(opened()).toBe(0);
      act(() => root.unmount());
      root = createRoot(container);

      const now = vi.spyOn(performance, "now");
      now.mockReturnValue(1_000);
      await show("newest", true);
      expect(banner()).toBeNull();
      // The turn ends a while after the thread opened.
      now.mockReturnValue(10_000);
      await show("newest", false);
      expect(banner()).not.toBeNull();
      expect(opened()).toBe(1);
      now.mockRestore();
    } finally {
      rect.mockRestore();
      Reflect.deleteProperty(Element.prototype, "animate");
      scope.animations = false;
    }
  });

  it("shows the questions of a background Status copy's report before the thread's own", async () => {
    await show("copied");
    const labels = [...container.querySelectorAll('[data-genui-renderer="composer"] button')].map(optionLabel);
    expect(labels).toEqual(expect.arrayContaining(["shipitmerge", "Wait"]));
    expect(labels).not.toContain("Use Redis");
  });

  it("shows nothing once the user has written since", async () => {
    await show("answered");
    expect(banner()).toBeNull();
  });

  it("shows nothing when the replies pushed up ask nothing", async () => {
    await show("report");
    expect(sdk.threads.timeline).toHaveBeenCalled();
    expect(banner()).toBeNull();
  });

  it("shows nothing in a new thread's message field", async () => {
    await show(null);
    expect(banner()).toBeNull();
  });

  it("folds on its heading and stays folded for the thread", async () => {
    await show("pushed");
    const heading = banner()?.querySelector("button");
    act(() => heading?.click());
    expect(heading?.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector('[data-genui-renderer="composer"]')).toBeNull();
    expect(banner()?.textContent).toContain("1 question waits");
    act(() => root.unmount());
    root = createRoot(container);
    await show("pushed");
    expect(banner()?.querySelector("button")?.getAttribute("aria-expanded")).toBe("false");
  });

  // A row id without BB's `|item:` tail is named whole, so it matches no message's item id.
  it("sends a pick only with the box's Send", async () => {
    await show("twice");
    const buttons = [...container.querySelectorAll<HTMLButtonElement>('[data-genui-renderer="composer"] button')];
    await act(async () => buttons.find((button) => optionLabel(button) === "Large")?.click());
    expect(sdk.threads.send).not.toHaveBeenCalled();
    await act(async () => container.querySelector<HTMLButtonElement>("[data-genui-send] button")?.click());
    expect(sdk.threads.send).toHaveBeenCalledWith(expect.objectContaining({ threadId: "twice", input: [expect.objectContaining({ type: "text", text: "Cache size: Large\nAnswer to form twice:assistant:2#1" })] }));
  });

  it("shows a plan's steps ticked, with no Go of its own", async () => {
    await show("plan");
    expect([...container.querySelectorAll('[data-genui-renderer="composer"] button')].map(optionLabel)).not.toContain("Go");
    expect([...container.querySelectorAll('[role="checkbox"]')].map((box) => box.getAttribute("aria-checked"))).toEqual(["true", "true"]);
  });
});
