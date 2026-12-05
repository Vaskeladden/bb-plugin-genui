// @vitest-environment jsdom
// A file a reply Load()ed and that is then rewritten at the same path: a
// later reply in the same page must read it afresh, never the copy an
// earlier block read, while the earlier block keeps showing what it showed.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { installTestPluginRuntime } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SlotFence } from "./SlotFence";
import { UiDirective } from "./UiDirective";

const { rpc, files, stored } = vi.hoisted(() => {
  // The thread's files as they are now, by path.
  const files = new Map<string, unknown>();
  // Stored UIs (the <ui id> directive) by id, and their source being read.
  const stored = new Map<string, string>();
  const rpc = {
    call: vi.fn(async (method: string, params: { path?: string; id?: string }) => {
      if (method === "get_ui") return { source: stored.get(params.id ?? "") ?? "" };
      if (method !== "load_data") return { ok: false, error: "not here" };
      const path = params.path ?? "";
      return files.has(path) ? { ok: true, value: structuredClone(files.get(path)) } : { ok: false, error: `${path} not found` };
    }),
  };
  return { rpc, files, stored };
});

vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  useComposers: () => [],
  useComposer: () => ({ scope: { kind: "thread", threadId: "thread" }, isRunning: false }),
  useSdk: () => ({ subscribe: () => () => {}, threads: { conversationOutline: () => new Promise(() => {}) } }),
  useBbNavigate: () => ({}),
  useRpc: () => rpc,
  useSettings: () => ({ values: { animations: false }, isLoading: false }),
  experimental_Icon: () => <span aria-hidden="true" />,
}));

const PATH = "$BB_THREAD_STORAGE/byraer/mocker/visning.json";
const FIRST = { retninger: [{ navn: "Rolig", ide: "Hav", farger: [{ hex: "#224466", navn: "Dyp" }] }] };
const SECOND = { retninger: [...FIRST.retninger, { navn: "Eventyret", ide: "Skog", farger: [{ hex: "#335522", navn: "Mose" }] }] };

/** Lists the directions the file has when the block reads it. */
const LIST = `m = Load("${PATH}")
Text(m.retninger.map(x => x.navn).join(", "))`;
/** The reported block: it find()s the entry the rewrite added. */
const FIND = `m = Load("${PATH}")
r = m.retninger.find(x => x.navn == "Eventyret")
Card("Eventyret", [Text(r.ide), Swatches(r.farger.map(f => ({value: f.hex, name: f.navn})))])`;

let container: HTMLDivElement;
let root: Root;
/** A thread of its own per test: the page's file cache outlives a test. */
let thread = "";
let threads = 0;

/** Replies of one thread, each showing one ```ui block, by reply number. */
function renderReplies(replies: Readonly<Record<number, string>>): void {
  act(() =>
    root.render(
      Object.entries(replies).map(([reply, code]) => (
        <div key={reply} data-reply={reply}>
          <SlotFence
            language="ui"
            status="closed"
            code={code}
            index={0}
            message={{ id: `${thread}:assistant:${reply}`, threadId: thread, turnId: "turn", projectId: "project" }}
            Original={() => null}
          />
        </div>
      )),
    ),
  );
}

/** One row BB keeps mounted while it shows reply `n`'s block in it. */
function renderRow(n: number, code: string): void {
  act(() =>
    root.render(
      <div data-reply="row">
        <SlotFence
          language="ui"
          status="closed"
          code={code}
          index={0}
          message={{ id: `${thread}:assistant:${n}`, threadId: thread, turnId: "turn", projectId: "project" }}
          Original={() => null}
        />
      </div>,
    ),
  );
}

/** Reply `n` showing the stored UI `id` through its directive. */
function renderDirective(n: number, id: string): void {
  act(() =>
    root.render(
      <div data-reply={n}>
        <UiDirective
          attributes={{ id }}
          source={`::ui{id="${id}"}`}
          message={{ id: `${thread}:assistant:${n}`, threadId: thread, turnId: "turn", projectId: "project" }}
          openWorkspaceFile={() => false}
        />
      </div>,
    ),
  );
}

const reply = (n: number | "row") => container.querySelector(`[data-reply="${n}"]`)!.textContent ?? "";
const loads = () => rpc.call.mock.calls.filter(([method]) => method === "load_data").length;
const settle = () => act(async () => {});

beforeAll(() => installTestPluginRuntime());

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 720, 0));
  files.clear();
  thread = `thread${++threads}`;
  rpc.call.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a file rewritten between two replies", () => {
  it("is read afresh by the later reply, while the earlier one keeps its own copy", async () => {
    files.set(PATH, FIRST);
    renderReplies({ 1: LIST });
    await settle();
    expect(reply(1)).toMatch(/^Rolig(?!,)/);

    // The agent rewrites the file, check_ui passes on the fresh file, and the next reply reads it.
    files.set(PATH, SECOND);
    renderReplies({ 1: LIST, 2: FIND });
    await settle();
    expect(reply(2)).toContain("Skog");
    expect(reply(2)).toContain("#335522");
    expect(reply(2)).not.toContain("is null");
    expect(reply(1)).toMatch(/^Rolig(?!,)/);

    // BB's timeline drops both rows (scrolled past, the thread left) and mounts them again.
    act(() => root.render(null));
    const before = loads();
    renderReplies({ 1: LIST, 2: FIND });
    // Each renders on its first frame from what it read itself, without reading again.
    expect(reply(1)).toMatch(/^Rolig(?!,)/);
    expect(reply(2)).toContain("Skog");
    expect(loads()).toBe(before);
  });

  it("says once, naming the variable, when the entry is not in the file", async () => {
    files.set(PATH, FIRST);
    renderReplies({ 1: FIND });
    await settle();
    expect(reply(1).split("`r` is null: find() matched nothing").length - 1).toBe(1);
    expect(reply(1)).not.toContain("arrow functions");
  });

  it("is read afresh when a row BB keeps mounted shows another reply's block", async () => {
    files.set(PATH, FIRST);
    renderRow(1, LIST);
    await settle();
    expect(reply("row")).toMatch(/^Rolig(?!,)/);
    files.set(PATH, SECOND);
    const before = loads();
    renderRow(2, LIST);
    await settle();
    expect(loads()).toBe(before + 1);
    expect(reply("row")).toMatch(/^Rolig, Eventyret/);
  });

  it("keeps a stored UI's own copy when it is shown again, after its source is read", async () => {
    stored.set("abcdefghij", LIST);
    files.set(PATH, FIRST);
    renderDirective(1, "abcdefghij");
    await settle();
    expect(reply(1)).toMatch(/^Rolig(?!,)/);
    files.set(PATH, SECOND);
    act(() => root.render(null));
    renderDirective(1, "abcdefghij");
    await settle();
    expect(reply(1)).toMatch(/^Rolig(?!,)/);
  });

  it("says it once inside a Row too", async () => {
    files.set(PATH, FIRST);
    renderReplies({ 1: FIND.replace('Card("Eventyret", [', 'Row([') });
    await settle();
    expect(reply(1).split("`r` is null: find() matched nothing").length - 1).toBe(1);
  });
});
