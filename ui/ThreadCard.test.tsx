// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { threadCardSchema, type ThreadCard as Card } from "../core/thread-card";
import { resetThreadCardDiscovery, ThreadCard } from "./ThreadCard";

/** BB's side: the plugins that publish the method, and the shared query's state. */
const bb = vi.hoisted(() => ({
  state: {
    discover: async (): Promise<unknown[]> => [],
    discoveries: [] as unknown[],
    query: { data: undefined, error: null, isLoading: true } as { data: unknown; error: unknown; isLoading: boolean },
    queries: [] as unknown[],
  },
}));

vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  useSdk: () => ({
    plugins: {
      experimental_discoverRpc: (args: unknown) => {
        bb.state.discoveries.push(args);
        return bb.state.discover();
      },
    },
  }),
  experimental_useRpcQuery: (options: { pluginId: string; method: string; input: unknown }) => {
    bb.state.queries.push({ pluginId: options.pluginId, method: options.method, input: options.input });
    return { ...bb.state.query, isFetching: false, refetch: async () => {} };
  },
}));

const THREAD = "thr_card";
const METHOD = "thread-card.v1.get";
const provider = (pluginId: string) => ({ pluginId, method: METHOD, displayName: pluginId, inputSchema: {}, outputSchema: {}, methodDescription: null, registrationDescription: null });

const SAMPLE: Card = {
  label: "B530",
  kind: "Bug",
  title: "Invoices go out twice",
  chips: [
    { text: "In progress", color: "#22c55e", title: "Status" },
    { text: "High", color: null, title: null },
    { text: "Blocked", color: "red", title: null },
  ],
  links: [{ label: "Issue", url: "https://example.test/b530" }],
  sections: [
    { heading: "What", text: "The second run sends again.", note: "Seen twice\nlast on Monday", list: [], links: [], attention: false },
    { heading: "Waiting on you", text: "Pick a fix.", note: "", list: ["Read the log", "Answer the question"], links: [], attention: true },
    { heading: "PRs", text: "", note: "", list: [], links: [{ label: "os#12", url: "https://example.test/pr/12" }, { label: "os#13", url: null }], attention: false },
  ],
};

let container: HTMLDivElement;
let root: Root;

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
}

async function render(): Promise<void> {
  act(() => root.render(<ThreadCard threadId={THREAD} />));
  await settle();
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetThreadCardDiscovery();
  bb.state.discover = async () => [provider("example-provider")];
  bb.state.discoveries = [];
  bb.state.query = { data: SAMPLE, error: null, isLoading: false };
  bb.state.queries = [];
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("the thread card", () => {
  it("renders nothing when no plugin provides one, and looks again on the next mount", async () => {
    bb.state.discover = async () => [];
    await render();
    expect(container.innerHTML).toBe("");
    expect(bb.state.queries).toEqual([]);
    expect(bb.state.discoveries).toEqual([{ method: METHOD }]);

    act(() => root.unmount());
    root = createRoot(container);
    bb.state.discover = async () => [provider("example-provider")];
    await render();
    expect(bb.state.discoveries).toHaveLength(2);
    expect(container.querySelector("[data-thread-card]")).not.toBeNull();
  });

  it("renders nothing when discovery fails, and looks again on the next mount", async () => {
    bb.state.discover = async () => {
      throw new Error("offline");
    };
    await render();
    expect(container.innerHTML).toBe("");

    act(() => root.unmount());
    root = createRoot(container);
    bb.state.discover = async () => [provider("example-provider")];
    await render();
    expect(container.querySelector("[data-thread-card]")).not.toBeNull();
  });

  it("keeps a found provider for the page, and reads from the first by plugin id", async () => {
    bb.state.discover = async () => [provider("zeta"), provider("alpha")];
    await render();
    expect(bb.state.queries.at(-1)).toEqual({ pluginId: "alpha", method: METHOD, input: { threadId: THREAD } });

    act(() => root.unmount());
    root = createRoot(container);
    await render();
    expect(bb.state.discoveries).toHaveLength(1);
  });

  it("draws the card at once on a remount once a provider was found", async () => {
    await render();
    expect(container.querySelector("[data-thread-card]")).not.toBeNull();

    act(() => root.unmount());
    root = createRoot(container);
    // No settling: the first render already has the provider.
    act(() => root.render(<ThreadCard threadId={THREAD} />));
    expect(container.querySelector("[data-thread-card]")).not.toBeNull();
    expect(bb.state.discoveries).toHaveLength(1);
  });

  it("renders nothing while loading, on an error before any good read, on null and on an answer that breaks the contract", async () => {
    bb.state.query = { data: undefined, error: null, isLoading: true };
    await render();
    expect(container.innerHTML).toBe("");

    bb.state.query = { data: undefined, error: new Error("boom"), isLoading: false };
    await render();
    expect(container.innerHTML).toBe("");


    bb.state.query = { data: null, error: null, isLoading: false };
    await render();
    expect(container.innerHTML).toBe("");

    bb.state.query = { data: { ...SAMPLE, sections: "none" }, error: null, isLoading: false };
    await render();
    expect(container.innerHTML).toBe("");
  });

  it("keeps the last good card when a later refresh fails", async () => {
    bb.state.query = { data: SAMPLE, error: new Error("refresh failed"), isLoading: false };
    await render();
    expect(container.querySelector("[data-thread-card] h2")?.textContent).toBe("Invoices go out twice");
  });

  it("draws the header, chips, links and sections in order", async () => {
    await render();
    const card = container.querySelector("[data-thread-card]");
    expect(card).not.toBeNull();
    expect(card?.querySelector(".font-mono")?.textContent).toBe("B530");
    expect(card?.textContent).toContain("Bug");
    expect(card?.querySelector("h2")?.textContent).toBe("Invoices go out twice");

    const chips = [...card!.querySelectorAll<HTMLElement>("[data-chip]")];
    expect(chips[0].textContent).toBe("In progress");
    expect(chips[0].title).toBe("Status");
    expect(chips[0].style.backgroundColor).not.toBe("");
    expect(chips[1].textContent).toBe("High");
    expect(chips[1].hasAttribute("title")).toBe(false);
    expect(chips[1].style.backgroundColor).toBe("");
    // Any CSS colour works, not only #rrggbb.
    expect(container.innerHTML).toContain("color-mix(in srgb, red 20%, transparent)");

    const issue = card!.querySelector<HTMLAnchorElement>('a[href="https://example.test/b530"]');
    expect(issue?.textContent).toBe("Issue");
    expect(issue?.target).toBe("_blank");
    expect(issue?.rel).toBe("noreferrer");

    const sections = [...card!.querySelectorAll("[data-section]")];
    expect(sections.map((section) => section.querySelector("h3")?.textContent)).toEqual(["What", "Waiting on you", "PRs"]);
    expect(sections[0].textContent).toContain("The second run sends again.");
    expect(sections[0].querySelector(".whitespace-pre-line")?.textContent).toBe("Seen twice\nlast on Monday");
  });

  it("draws the checklist, a link without an address as text, and the attention callout", async () => {
    await render();
    const sections = [...container.querySelectorAll("[data-section]")];
    expect([...sections[1].querySelectorAll("li")].map((item) => item.textContent)).toEqual(["☐Read the log", "☐Answer the question"]);

    expect(sections[1].hasAttribute("data-attention")).toBe(true);
    expect(sections[1].className).toContain("border-amber-500/50");
    expect(sections[1].className).toContain("@xl:col-span-2");
    expect(sections[0].hasAttribute("data-attention")).toBe(false);

    expect(sections[2].querySelector("a")?.textContent).toBe("os#12");
    const plain = [...sections[2].querySelectorAll("[data-chip]")];
    expect(plain.map((chip) => chip.tagName + chip.textContent)).toEqual(["SPANos#13"]);
    expect(sections[2].querySelectorAll("a")).toHaveLength(1);
  });
});

describe("the thread card contract", () => {
  it("accepts the sample and rejects a broken card", () => {
    expect(threadCardSchema.safeParse(SAMPLE).success).toBe(true);
    expect(threadCardSchema.safeParse({ ...SAMPLE, chips: [{ text: "x" }] }).success).toBe(false);
    expect(threadCardSchema.safeParse({ ...SAMPLE, links: [{ label: "no url key" }] }).success).toBe(false);
    const { title: _title, ...untitled } = SAMPLE;
    expect(threadCardSchema.safeParse(untitled).success).toBe(false);
  });
});
