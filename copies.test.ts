import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCopies, sessionLeftovers } from "./copies";
import { PUT_AWAY_READ_MS } from "./usage";

const COPY_SID = "2dfc6e6a-2cc5-460f-8289-7b4a8434dfb5";
const SOURCE_SID = "6157bcc3-7828-44fd-9a29-f42e3e00259d";

/** Token counts as Claude Code reports them: `inputTokens` leaves out the cached ones. */
function claudeCounts() {
  return { totalTokens: 1_300, inputTokens: 100, cachedInputTokens: 1_000, cacheReadInputTokens: 900, cacheWriteInputTokens: 100, outputTokens: 200 };
}
/** Token counts as Codex reports them: `inputTokens` includes the cached ones. */
function codexCounts(input: number, cached: number, output: number) {
  return { totalTokens: input + output, inputTokens: input, cachedInputTokens: cached, cacheReadInputTokens: cached, cacheWriteInputTokens: 0, outputTokens: output };
}
function usageEvent(seq: number, total: object, last: object) {
  return { seq, type: "thread/tokenUsage/updated", data: { tokenUsage: { total, last } } };
}

describe("sessionLeftovers", () => {
  const root = "/home/p/.claude/projects";
  const file = `${root}/-Users-p-work/${COPY_SID}.jsonl`;

  it("deletes the session file and the folder beside it", () => {
    expect(sessionLeftovers(root, COPY_SID, new Set([SOURCE_SID]), [file])).toEqual([file, `${root}/-Users-p-work/${COPY_SID}`]);
  });

  it("deletes nothing for an id that is not a session id, or one the source has used", () => {
    expect(sessionLeftovers(root, "../../etc", new Set(), [file])).toEqual([]);
    expect(sessionLeftovers(root, COPY_SID, new Set([COPY_SID]), [file])).toEqual([]);
  });

  it("never deletes outside the projects folder, or deeper than one folder", () => {
    expect(sessionLeftovers(root, COPY_SID, new Set(), [`/tmp/x/${COPY_SID}.jsonl`])).toEqual([]);
    expect(sessionLeftovers(root, COPY_SID, new Set(), [`${root}/${COPY_SID}.jsonl`])).toEqual([]);
    expect(sessionLeftovers(root, COPY_SID, new Set(), [`${root}/a/b/${COPY_SID}.jsonl`])).toEqual([]);
    expect(sessionLeftovers(root, COPY_SID, new Set(), [`${root}/../x/${COPY_SID}.jsonl`])).toEqual([]);
    expect(sessionLeftovers(root, COPY_SID, new Set(), [`${root}/a/other.jsonl`])).toEqual([]);
  });
});

describe("a board copy's Claude session", () => {
  let projects: string;
  const folder = () => path.join(projects, "-Users-p-work");
  const sessionFile = (sid: string) => path.join(folder(), `${sid}.jsonl`);

  beforeEach(() => {
    projects = mkdtempSync(path.join(tmpdir(), "genui-copies-"));
    mkdirSync(path.join(folder(), COPY_SID, "subagents"), { recursive: true });
    writeFileSync(sessionFile(COPY_SID), "x".repeat(1000));
    writeFileSync(path.join(folder(), COPY_SID, "subagents", "a.jsonl"), "y".repeat(24));
    writeFileSync(sessionFile(SOURCE_SID), "source");
  });
  afterEach(() => rmSync(projects, { recursive: true, force: true }));

  /**
   * bb's events list as it answers: at most 100 events a page (a bigger limit is refused), newest first,
   * `beforeSeq` for the page before. The source has used `SOURCE_SID` in its oldest turn, then many turns
   * of another session, so its first page does not name `SOURCE_SID`.
   */
  function eventsOf(threadId: string, copySids: readonly string[], sourceTurns: number) {
    if (threadId !== "thr_source") return copySids.map((providerThreadId, seq) => ({ seq: seq + 1, type: "thread/identity", data: { providerThreadId } }));
    const later = "aaaaaaaa-2cc5-460f-8289-7b4a8434dfb5";
    return [SOURCE_SID, ...Array.from({ length: sourceTurns }, () => later)].map((providerThreadId, index) => ({
      seq: index + 1,
      type: index === 0 ? "thread/identity" : "turn/started",
      data: { providerThreadId },
    }));
  }

  async function start({ copySids = [COPY_SID] as readonly string[], deleteFails = false, sourceTurns = 3, pageFails = false } = {}) {
    const host = createFakePluginHost({ pluginId: "genui" });
    const logs: string[] = [];
    host.bb.log.info = (message: string) => void logs.push(message);
    host.bb.log.warn = (message: string) => void logs.push(`warn: ${message}`);
    const copies = createCopies(host.bb, { isPersonThread: () => true, claudeProjectsDir: projects });
    let next = 0;
    host.harness.sdk.stub("threads.fork", async () => ({ id: `thr_copy0${++next}` }));
    host.harness.sdk.stub("threads.delete", async () => {
      if (deleteFails) throw new Error("no");
      return { ok: true };
    });
    host.harness.sdk.stub("threads.archive", async () => ({ ok: true }));
    host.harness.sdk.stub("threads.defaultExecutionOptions", async () => ({ model: "claude-opus-5-5", reasoningLevel: "high" }));
    host.harness.sdk.stub(
      "threads.events.list",
      async ({ threadId, limit, order, beforeSeq, types }: { threadId: string; limit?: string; order?: string; beforeSeq?: string; types?: string[] }) => {
        if (types?.includes("thread/tokenUsage/updated")) return [usageEvent(1, claudeCounts(), claudeCounts())];
        if (Number(limit ?? 100) > 100) throw new Error("HTTP 400: Thread event limit cannot exceed 100");
        if (pageFails && beforeSeq !== undefined) throw new Error("HTTP 500");
        const all = eventsOf(threadId, copySids, sourceTurns).filter((event) => beforeSeq === undefined || event.seq < Number(beforeSeq));
        const ordered = order === "desc" ? all.reverse() : all;
        return ordered.slice(0, Number(limit ?? 100));
      },
    );
    const idle = (id: string, providerId = "claude-code") =>
      host.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id, providerId }), lastAssistantText: "Done." });
    return { host, copies, logs, idle };
  }

  it("is deleted with the copy, and the bytes freed are logged", async () => {
    const { copies, logs, idle } = await start();
    await copies.run("thr_source", "update", "board");
    await idle("thr_copy01");
    expect(existsSync(sessionFile(COPY_SID))).toBe(false);
    expect(existsSync(path.join(folder(), COPY_SID))).toBe(false);
    expect(existsSync(sessionFile(SOURCE_SID))).toBe(true);
    expect(logs).toContain(`copy: deleted thr_copy01's Claude session ${COPY_SID}, 1024 bytes freed`);
  });

  it("is deleted with the copy when the source has more turns than one page of events, never the source's", async () => {
    const { copies, logs, idle } = await start({ sourceTurns: 250 });
    await copies.run("thr_source", "update", "board");
    await idle("thr_copy01");
    expect(logs.filter((line) => line.startsWith("warn:"))).toEqual([]);
    expect(existsSync(sessionFile(COPY_SID))).toBe(false);
    expect(existsSync(sessionFile(SOURCE_SID))).toBe(true);
  });

  it("reads a source with exactly one full page of events to its end", async () => {
    const { copies, logs, idle } = await start({ sourceTurns: 99 });
    await copies.run("thr_source", "update", "board");
    await idle("thr_copy01");
    expect(logs.filter((line) => line.startsWith("warn:"))).toEqual([]);
    expect(existsSync(sessionFile(COPY_SID))).toBe(false);
  });

  it("stays when bb answers the same page again, rather than reading in a loop", async () => {
    const { host, copies, logs, idle } = await start({ copySids: [COPY_SID], sourceTurns: 250 });
    host.harness.sdk.stub("threads.events.list", async ({ threadId }: { threadId: string }) =>
      threadId === "thr_source" ? eventsOf(threadId, [], 250).reverse().slice(0, 100) : eventsOf(threadId, [COPY_SID], 0),
    );
    await copies.run("thr_source", "update", "board");
    await idle("thr_copy01");
    expect(logs.some((line) => line.includes("did not page back"))).toBe(true);
    expect(existsSync(sessionFile(COPY_SID))).toBe(true);
  });

  it("stays when the source's events can't all be read, so its own session is never taken for the copy's", async () => {
    const { copies, idle } = await start({ copySids: [SOURCE_SID], sourceTurns: 250, pageFails: true });
    await copies.run("thr_source", "update", "board");
    await idle("thr_copy01");
    expect(existsSync(sessionFile(SOURCE_SID))).toBe(true);
    expect(existsSync(sessionFile(COPY_SID))).toBe(true);
  });

  it("stays for a Status copy, another provider, a failed delete, and the source's own session", async () => {
    for (const [purpose, options, provider] of [
      ["status", {}, "claude-code"],
      ["board", {}, "codex"],
      ["board", { deleteFails: true }, "claude-code"],
      ["board", { copySids: [SOURCE_SID] }, "claude-code"],
    ] as const) {
      const { copies, idle } = await start(options);
      await copies.run("thr_source", "update", purpose);
        await idle("thr_copy01", provider);
      expect(existsSync(sessionFile(COPY_SID))).toBe(true);
      expect(existsSync(sessionFile(SOURCE_SID))).toBe(true);
    }
  });
});

describe("a copy's usage line", () => {
  let dir: string;
  let log: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "genui-usage-test-"));
    log = path.join(dir, "model-chooser", "choices.jsonl");
    vi.stubEnv("MODEL_CHOOSER_LOG", log);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  // A Codex fork's totals start at its source's (30M input here); the copy then makes three calls.
  const reports = [
    usageEvent(10, codexCounts(30_100_000, 29_000_000, 20_040), codexCounts(100_000, 0, 40)),
    usageEvent(20, codexCounts(30_201_000, 29_099_000, 20_340), codexCounts(101_000, 99_000, 300)),
    usageEvent(30, codexCounts(30_303_000, 29_199_000, 20_370), codexCounts(102_000, 100_000, 30)),
  ];
  const codexUse = { input_tokens: 303_000, cached_input_tokens: 199_000, cache_write_tokens: 0, output_tokens: 370 };

  function setup() {
    const host = createFakePluginHost({ pluginId: "genui" });
    const warns: string[] = [];
    host.bb.log.warn = (message: string) => void warns.push(message);
    const copies = createCopies(host.bb, { isPersonThread: () => true, claudeProjectsDir: dir });
    /** The usage events bb still has: all while the copy runs, only the newest once it is idle. */
    const bbHas = { reports: [] as ReturnType<typeof usageEvent>[] };
    host.harness.sdk.stub("threads.fork", async () => ({ id: "thr_copy01" }));
    host.harness.sdk.stub("threads.delete", async () => ({ ok: true }));
    host.harness.sdk.stub("threads.archive", async () => ({ ok: true }));
    host.harness.sdk.stub("threads.defaultExecutionOptions", async () => ({ model: "gpt-6", reasoningLevel: "low" }));
    host.harness.sdk.stub("threads.events.list", async ({ types }: { types?: string[] }) =>
      types?.includes("thread/tokenUsage/updated") ? [...bbHas.reports].reverse() : [],
    );
    const thread = (providerId: string) => makeThreadResponse({ id: "thr_copy01", providerId });
    /** A batch of events: bb then has the first `upTo` reports (NaN: leaves them as the test set them). */
    const arrive = (upTo: number, providerId = "codex") => {
      if (!Number.isNaN(upTo)) bbHas.reports = reports.slice(0, upTo);
      return host.harness.behavior.emitThreadEvent("experimental_thread.events", { thread: thread(providerId), sequence: upTo * 10 });
    };
    const idle = (providerId = "codex") => host.harness.behavior.emitThreadEvent("thread.idle", { thread: thread(providerId), lastAssistantText: "Done." });
    const line = async () => {
      await vi.waitFor(() => expect(existsSync(log)).toBe(true));
      const lines = readFileSync(log, "utf8").trimEnd().split("\n");
      expect(lines).toHaveLength(1);
      return JSON.parse(lines[0]!) as Record<string, unknown>;
    };
    return { host, copies, warns, bbHas, arrive, idle, line };
  }
  const deleted = (host: ReturnType<typeof createFakePluginHost>) => host.harness.sdk.callsTo("threads.delete").length;

  it("holds a Claude copy's session total, input with the cached tokens", async () => {
    const { host, copies, bbHas, idle, line } = setup();
    await copies.run("thr_source", "update", "board");
    bbHas.reports = [usageEvent(5, claudeCounts(), claudeCounts())];
    await idle("claude-code");
    expect(await line()).toEqual({
      kind: "usage",
      ts: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      role: "board",
      purpose: "board",
      copy_id: "thr_copy01",
      source_thread: "thr_source",
      provider: "claude-code",
      model: "gpt-6",
      effort: "low",
      calls: null,
      input_tokens: 1_100,
      cached_input_tokens: 900,
      cache_write_tokens: 100,
      output_tokens: 200,
    });
    expect(deleted(host)).toBe(1);
  });

  it("holds a Codex copy's own use, without the total it inherited, and its calls", async () => {
    const { copies, bbHas, arrive, idle, line } = setup();
    await copies.run("thr_source", "update", "board");
    await arrive(1);
    await arrive(2);
    await arrive(3);
    bbHas.reports = reports.slice(2);
    await idle();
    expect(await line()).toMatchObject({ provider: "codex", calls: 3, ...codexUse });
  });

  it("holds no call count when a report went unseen, the tokens still", async () => {
    const { copies, bbHas, arrive, idle, line } = setup();
    await copies.run("thr_source", "update", "board");
    await arrive(1);
    bbHas.reports = reports.slice(2);
    await idle();
    expect(await line()).toMatchObject({ calls: null, ...codexUse });
  });

  it("says why instead of numbers when a Codex copy's first report was never seen", async () => {
    const { host, copies, warns, bbHas, idle, line } = setup();
    await copies.run("thr_source", "update", "board");
    bbHas.reports = reports.slice(2);
    await idle();
    const written = await line();
    expect(written).toMatchObject({ usage: null, usage_error: "first report not seen" });
    expect(written).not.toHaveProperty("input_tokens");
    expect(warns).toContain("copy: could not read thr_copy01's token usage: first report not seen");
    expect(deleted(host)).toBe(1);
  });

  it("keeps what it noted across a reload", async () => {
    const before = setup();
    await before.copies.run("thr_source", "update", "board");
    await before.arrive(1);
    // A new plugin instance: a new host with what the first one kept.
    const after = setup();
    for (const key of await before.host.bb.storage.kv.list("")) await after.host.bb.storage.kv.set(key, await before.host.bb.storage.kv.get(key));
    await after.copies.ready;
    after.bbHas.reports = reports.slice(2);
    await after.idle();
    expect(await after.line()).toMatchObject(codexUse);
  });

  it("is written with the failed read's reason, and the copy is deleted all the same", async () => {
    const { host, copies, idle, line } = setup();
    host.harness.sdk.stub("threads.events.list", async () => {
      throw new Error("HTTP 500");
    });
    host.harness.sdk.stub("threads.defaultExecutionOptions", async () => {
      throw new Error("HTTP 500");
    });
    await copies.run("thr_source", "update", "board");
    await idle();
    expect(await line()).toMatchObject({ usage: null, usage_error: "read_failed", model: null, effort: null });
    expect(deleted(host)).toBe(1);
  });

  it("failing to be written does not keep the copy", async () => {
    mkdirSync(log, { recursive: true });
    const { host, copies, warns, idle } = setup();
    await copies.run("thr_source", "update", "board");
    await idle("claude-code");
    await vi.waitFor(() => expect(warns.some((warn) => warn.startsWith("copy: could not log thr_copy01's token usage"))).toBe(true));
    expect(deleted(host)).toBe(1);
  });

  it("names an archived copy's purpose as its role", async () => {
    const { host, copies, bbHas, idle, line } = setup();
    await copies.run("thr_source", "report", "status");
    bbHas.reports = [usageEvent(5, claudeCounts(), claudeCounts())];
    await idle("claude-code");
    expect(await line()).toMatchObject({ role: "status", purpose: "status", input_tokens: 1_100 });
    expect(host.harness.sdk.callsTo("threads.archive")).toHaveLength(1);
  });

  /** A usage read bb has not answered yet; `answer` lets every one so far through. */
  function holdReads(host: ReturnType<typeof createFakePluginHost>) {
    const held: Array<() => void> = [];
    let reads = 0;
    host.harness.sdk.stub("threads.events.list", ({ types }: { types?: string[] }) => {
      if (!types?.includes("thread/tokenUsage/updated")) return Promise.resolve([]);
      reads += 1;
      return new Promise((resolve) => held.push(() => resolve([reports[0]])));
    });
    return { reads: () => reads, answer: () => held.splice(0).forEach((resolve) => resolve()) };
  }

  it("never holds up putting the copy away longer than its bound, also behind a read under way", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { host, copies, arrive, idle, line } = setup();
      host.harness.sdk.stub("threads.defaultExecutionOptions", () => new Promise(() => {}));
      await copies.run("thr_source", "update", "board");
      holdReads(host);
      void arrive(1);
      const ended = idle();
      await vi.advanceTimersByTimeAsync(PUT_AWAY_READ_MS - 1);
      expect(deleted(host)).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(deleted(host)).toBe(1);
      await ended;
      vi.useRealTimers();
      expect(await line()).toMatchObject({ usage: null, usage_error: "timeout", model: null, effort: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps one noting waiting however many events arrive, and leaves nothing noted of a copy put away", async () => {
    const { host, copies, arrive, idle, line } = setup();
    await copies.run("thr_source", "update", "board");
    const held = holdReads(host);
    const events = [arrive(1)];
    await vi.waitFor(() => expect(held.reads()).toBe(1));
    for (let i = 0; i < 20; i++) events.push(arrive(1));
    held.answer();
    await vi.waitFor(() => expect(held.reads()).toBe(2));
    held.answer();
    await Promise.all(events);
    expect(held.reads()).toBe(2);
    // A noting under way as the copy is put away stores nothing after it.
    events.push(arrive(1));
    await vi.waitFor(() => expect(held.reads()).toBe(3));
    const ended = idle();
    await vi.waitFor(() => expect(deleted(host)).toBe(1), { timeout: PUT_AWAY_READ_MS + 1_000 });
    held.answer();
    await Promise.all([ended, ...events]);
    await line();
    await vi.waitFor(async () => expect(await host.bb.storage.kv.list("copyUsage:")).toEqual([]));
  });

  it("gives no number when a full page of reports may have cut the first one off", async () => {
    const { copies, bbHas, arrive, idle, line } = setup();
    await copies.run("thr_source", "update", "board");
    bbHas.reports = Array.from({ length: 100 }, (_, i) => usageEvent(i + 1, codexCounts(1_000 * (i + 2), 0, i + 1), codexCounts(1_000, 0, 1)));
    await arrive(Number.NaN);
    // bb prunes to the newest: it must not stand in for the first.
    bbHas.reports = bbHas.reports.slice(-1);
    await idle();
    expect(await line()).toMatchObject({ usage: null, usage_error: "first report not seen" });
  });

  it("stays far below 4 KB, so its append is one piece", async () => {
    const { host, copies, bbHas, idle, line } = setup();
    host.harness.sdk.stub("threads.defaultExecutionOptions", async () => ({ model: "m".repeat(10_000), reasoningLevel: "e".repeat(10_000) }));
    await copies.run("thr_source", "update", "board");
    bbHas.reports = [usageEvent(5, claudeCounts(), claudeCounts())];
    await idle("claude-code");
    await line();
    expect(readFileSync(log).byteLength).toBeLessThan(4096);
  });
});

