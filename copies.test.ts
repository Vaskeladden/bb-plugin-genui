import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCopies, sessionLeftovers } from "./copies";

const COPY_SID = "2dfc6e6a-2cc5-460f-8289-7b4a8434dfb5";
const SOURCE_SID = "6157bcc3-7828-44fd-9a29-f42e3e00259d";

const USAGE = "thread/tokenUsage/updated";
type Counts = { totalTokens: number; inputTokens: number; cachedInputTokens: number; cacheReadInputTokens?: number; cacheWriteInputTokens?: number; outputTokens: number };
/** Token counts as Claude Code reports them: `inputTokens` leaves out the cached ones. */
function claudeCounts(): Counts {
  return { totalTokens: 1_300, inputTokens: 100, cachedInputTokens: 1_000, cacheReadInputTokens: 900, cacheWriteInputTokens: 100, outputTokens: 200 };
}
/** Token counts as Codex reports them: `inputTokens` includes the cached ones. */
function codexCounts(input: number, cached: number, output: number): Counts {
  return { totalTokens: input + output, inputTokens: input, cachedInputTokens: cached, cacheReadInputTokens: cached, cacheWriteInputTokens: 0, outputTokens: output };
}
const add = (a: Counts, b: Counts): Counts => ({
  totalTokens: a.totalTokens + b.totalTokens,
  inputTokens: a.inputTokens + b.inputTokens,
  cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
  cacheReadInputTokens: (a.cacheReadInputTokens ?? 0) + (b.cacheReadInputTokens ?? 0),
  cacheWriteInputTokens: (a.cacheWriteInputTokens ?? 0) + (b.cacheWriteInputTokens ?? 0),
  outputTokens: a.outputTokens + b.outputTokens,
});
type Row = { seq: number; type: string; scope: object; data: object; createdAt?: number };
const inTurn = (turnId: string) => ({ kind: "turn", turnId });
function usageEvent(seq: number, turnId: string, total: Counts, last: Counts, providerThreadId = "sess-copy"): Row {
  return { seq, type: USAGE, scope: inTurn(turnId), data: { providerThreadId, tokenUsage: { total, last } } };
}
function turnStarted(seq: number, turnId: string, parentToolCallId?: string): Row {
  return { seq, type: "turn/started", scope: inTurn(turnId), data: { providerThreadId: "p", ...(parentToolCallId === undefined ? {} : { parentToolCallId }) } };
}
function requested(seq: number, model: string, reasoningLevel: string): Row {
  return { seq, type: "client/turn/requested", scope: { kind: "thread" }, data: { execution: { model, reasoningLevel } } };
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
    host.harness.sdk.stub(
      "threads.events.list",
      async ({ threadId, limit, order, beforeSeq, types }: { threadId: string; limit?: string; order?: string; beforeSeq?: string; types?: string[] }) => {
        if (types?.includes("thread/tokenUsage/updated") && threadId !== "thr_source") return [usageEvent(3, "c1", claudeCounts(), claudeCounts()), turnStarted(2, "c1")];
        if (types?.includes("client/turn/requested")) return [requested(1, "claude-opus-5-5", "high")];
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
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  // A Codex source whose session stands at 30M input; its fork carries that total on and adds three calls.
  const sourceTotal = codexCounts(30_000_000, 29_000_000, 20_000);
  const codexUse = codexCounts(303_000, 199_000, 370);
  const codexFields = { input_tokens: 303_000, cached_input_tokens: 199_000, cache_write_tokens: 0, output_tokens: 370 };
  const sourceEvents = (): Row[] => [turnStarted(5, "s1"), usageEvent(9, "s1", sourceTotal, codexCounts(100_000, 90_000, 50), "sess-source")];
  const codexCopyEvents = (): Row[] => [
    requested(1, "gpt-6.2", "low"),
    turnStarted(2, "c1"),
    usageEvent(30, "c1", add(sourceTotal, codexUse), codexCounts(102_000, 100_000, 30)),
  ];

  async function setup({ seed = {} as Record<string, unknown>, copyEvents = codexCopyEvents() } = {}) {
    const host = createFakePluginHost({ pluginId: "genui" });
    for (const [key, value] of Object.entries(seed)) await host.bb.storage.kv.set(key, value);
    const warns: string[] = [];
    host.bb.log.warn = (message: string) => void warns.push(message);
    const events: Record<string, Row[]> = { thr_source: sourceEvents(), thr_copy01: copyEvents };
    const status: Record<string, string> = { thr_source: "idle", thr_copy01: "idle" };
    /** Whether the line was written when the copy was put away. */
    const atPutAway: boolean[] = [];
    const putAway = async () => {
      atPutAway.push(existsSync(log) && readFileSync(log, "utf8").includes("thr_copy01"));
      return { ok: true };
    };
    host.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) =>
      makeThreadResponse({ id: threadId, providerId: "codex", status: (status[threadId] ?? "idle") as "idle" }),
    );
    host.harness.sdk.stub("threads.fork", async () => ({ id: "thr_copy01" }));
    host.harness.sdk.stub("threads.delete", putAway);
    host.harness.sdk.stub("threads.archive", putAway);
    host.harness.sdk.stub("threads.events.list", async ({ threadId, types, limit }: { threadId: string; types?: string[]; limit?: string }) =>
      (events[threadId] ?? [])
        .filter((event) => types === undefined || types.includes(event.type))
        .sort((a, b) => b.seq - a.seq)
        .slice(0, Number(limit ?? 100)),
    );
    const copies = createCopies(host.bb, { isPersonThread: () => true, claudeProjectsDir: dir });
    const idle = (providerId = "codex") =>
      host.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: "thr_copy01", providerId }), lastAssistantText: "Done." });
    const lines = () => (existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n").filter((line) => line !== "") : []);
    const line = () => {
      expect(lines()).toHaveLength(1);
      return JSON.parse(lines()[0]!) as Record<string, unknown>;
    };
    const putAways = () => host.harness.sdk.callsTo("threads.delete").length + host.harness.sdk.callsTo("threads.archive").length;
    return { host, copies, warns, events, status, atPutAway, idle, line, lines, putAways };
  }

  it("holds a Claude copy's own session total, input with the cached tokens, and the model it was sent with", async () => {
    const { copies, idle, line, atPutAway } = await setup({
      copyEvents: [requested(1, "claude-opus-5-5", "high"), turnStarted(2, "c1"), usageEvent(5, "c1", claudeCounts(), claudeCounts())],
    });
    await copies.run("thr_source", "update", "board");
    await idle("claude-code");
    expect(line()).toEqual({
      kind: "usage",
      ts: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      role: "board",
      purpose: "board",
      copy_id: "thr_copy01",
      source_thread: "thr_source",
      provider: "claude-code",
      model: "claude-opus-5-5",
      effort: "high",
      calls: null,
      input_tokens: 1_100,
      cached_input_tokens: 900,
      cache_write_tokens: 100,
      output_tokens: 200,
    });
    expect(atPutAway).toEqual([true]);
  });

  it("holds a Claude copy of two turns in a new session whole, and one that went on in its source's session less the source's total", async () => {
    const two = add(claudeCounts(), claudeCounts());
    const fresh = await setup({ copyEvents: [requested(1, "claude-opus-5-5", "high"), turnStarted(2, "c2"), usageEvent(5, "c2", two, claudeCounts())] });
    fresh.events.thr_source = [turnStarted(5, "s1"), usageEvent(9, "s1", claudeCounts(), claudeCounts(), "sess-source")];
    await fresh.copies.run("thr_source", "update", "board");
    await fresh.idle("claude-code");
    expect(fresh.line()).toMatchObject({ input_tokens: 2_200, output_tokens: 400 });

    const continued = await setup({ copyEvents: [requested(1, "claude-opus-5-5", "high"), turnStarted(2, "c2"), usageEvent(5, "c2", two, claudeCounts(), "sess-source")] });
    rmSync(log, { force: true });
    continued.events.thr_source = [turnStarted(5, "s1"), usageEvent(9, "s1", claudeCounts(), claudeCounts(), "sess-source")];
    await continued.copies.run("thr_source", "update", "board");
    await continued.idle("claude-code");
    expect(continued.line()).toMatchObject({ input_tokens: 1_100, cached_input_tokens: 900, cache_write_tokens: 100, output_tokens: 200 });
  });

  it("holds a Codex copy's own use, without the total it carried on from its source", async () => {
    const { copies, idle, line, atPutAway } = await setup();
    await copies.run("thr_source", "update", "board");
    await idle();
    expect(line()).toMatchObject({ provider: "codex", model: "gpt-6.2", effort: "low", calls: null, ...codexFields });
    expect(atPutAway).toEqual([true]);
  });

  it("skips a subagent's report for the copy's own", async () => {
    const { copies, events, idle, line } = await setup();
    events.thr_copy01!.push(turnStarted(40, "n1", "call-1"), usageEvent(41, "n1", codexCounts(5, 0, 5), codexCounts(5, 0, 5), "sess-sub"));
    await copies.run("thr_source", "update", "board");
    await idle();
    expect(line()).toMatchObject(codexFields);
  });

  it("gives no number when where the source stood is not known: busy, its newest turn without a report, or cleared since", async () => {
    for (const change of [
      (s: Awaited<ReturnType<typeof setup>>) => void (s.status.thr_source = "active"),
      (s: Awaited<ReturnType<typeof setup>>) => void s.events.thr_source!.push(turnStarted(12, "s2")),
      (s: Awaited<ReturnType<typeof setup>>) => void s.events.thr_source!.push({ seq: 12, type: "thread/context/cleared", scope: { kind: "thread" }, data: {} }),
    ]) {
      rmSync(log, { force: true });
      const s = await setup();
      change(s);
      await s.copies.run("thr_source", "update", "board");
      await s.idle();
      const written = s.line();
      expect(written).toMatchObject({ usage: null, usage_error: "no_baseline", model: "gpt-6.2" });
      expect(written).not.toHaveProperty("input_tokens");
      expect(s.warns.some((warn) => warn.startsWith("copy: could not read thr_copy01's token usage: no_baseline ("))).toBe(true);
      expect(s.putAways()).toBe(1);
    }
  });

  it("says bad_counts for a malformed newest report, never an older report's subtotal", async () => {
    const { copies, events, idle, line } = await setup();
    events.thr_copy01!.push({ ...usageEvent(35, "c1", codexUse, codexUse), data: { providerThreadId: "sess-copy", tokenUsage: { total: { totalTokens: "x" }, last: codexUse } } });
    await copies.run("thr_source", "update", "board");
    await idle();
    expect(line()).toMatchObject({ usage: null, usage_error: "bad_counts" });
  });

  it("says bad_counts when the copy's total is below where the source stood", async () => {
    const { copies, events, idle, line } = await setup();
    events.thr_copy01 = [requested(1, "gpt-6.2", "low"), turnStarted(2, "c1"), usageEvent(30, "c1", codexCounts(200_000, 100_000, 50), codexCounts(100_000, 0, 20))];
    await copies.run("thr_source", "update", "board");
    await idle();
    expect(line()).toMatchObject({ usage: null, usage_error: "bad_counts" });
  });

  it("writes no cache split bb did not give", async () => {
    const counts = { totalTokens: 1_300, inputTokens: 100, cachedInputTokens: 1_000, outputTokens: 200 };
    const { copies, idle, line } = await setup({ copyEvents: [requested(1, "claude-opus-5-5", "high"), turnStarted(2, "c1"), usageEvent(5, "c1", counts, counts)] });
    await copies.run("thr_source", "update", "board");
    await idle("claude-code");
    expect(line()).toMatchObject({ input_tokens: 1_100, cached_input_tokens: null, cache_write_tokens: null, output_tokens: 200 });
  });

  it("names the model a fallback ran, not the one asked for", async () => {
    const { copies, events, idle, line } = await setup();
    events.thr_copy01!.push({ seq: 3, type: "provider/modelFallback", scope: inTurn("c1"), data: { fallbackModel: "gpt-6.1", originalModel: "gpt-6.2" } });
    await copies.run("thr_source", "update", "board");
    await idle();
    expect(line()).toMatchObject({ model: "gpt-6.1", effort: "low" });
  });

  it("says why the model is missing, with the numbers still there", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { host, copies, events, idle, line, putAways } = await setup();
    await copies.run("thr_source", "update", "board");
    host.harness.sdk.stub("threads.events.list", ({ types }: { types?: string[] }) =>
      types?.includes("client/turn/requested") ? new Promise(() => {}) : Promise.resolve([...events.thr_copy01!].sort((a, b) => b.seq - a.seq)),
    );
    const ended = idle();
    await vi.advanceTimersByTimeAsync(1_500);
    await until(() => putAways() === 1);
    await ended;
    expect(line()).toMatchObject({ model: null, effort: null, model_error: "timeout", ...codexFields });
  });

  /** Waits for real I/O (the append), with timers faked. */
  async function until(done: () => boolean) {
    for (let i = 0; i < 500 && !done(); i++) await new Promise((resolve) => setImmediate(resolve));
    expect(done()).toBe(true);
  }

  it("holds up putting the copy away for 1.5 seconds at most when bb does not answer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { host, copies, events, idle, line, putAways, atPutAway } = await setup();
    await copies.run("thr_source", "update", "board");
    host.harness.sdk.stub("threads.events.list", ({ types }: { types?: string[] }) =>
      types?.includes(USAGE) ? new Promise(() => {}) : Promise.resolve([...events.thr_copy01!].sort((a, b) => b.seq - a.seq)),
    );
    const ended = idle();
    await vi.advanceTimersByTimeAsync(1_499);
    expect(putAways()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await until(() => putAways() === 1);
    await ended;
    expect(line()).toMatchObject({ usage: null, usage_error: "timeout", model: "gpt-6.2" });
    expect(atPutAway).toEqual([true]);
  });

  it("ends a copy once when two ends meet: the second waits for the first's line", async () => {
    const { host, copies, events, idle, lines, putAways } = await setup();
    await copies.run("thr_source", "update", "board");
    let release = () => {};
    let reads = 0;
    host.harness.sdk.stub("threads.events.list", ({ types }: { types?: string[] }) => {
      const answer = [...events.thr_copy01!].sort((a, b) => b.seq - a.seq);
      if (!types?.includes(USAGE)) return Promise.resolve(answer);
      reads += 1;
      return new Promise((resolve) => (release = () => resolve(answer)));
    });
    const first = idle();
    await vi.waitFor(() => expect(reads).toBe(1));
    const second = idle();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(putAways()).toBe(0);
    release();
    await Promise.all([first, second]);
    expect(reads).toBe(1);
    expect(putAways()).toBe(1);
    expect(lines()).toHaveLength(1);
  });

  it("ends a copy that finished while the plugin was away, with where its source stood from before", async () => {
    const record = { sourceId: "thr_source", purpose: "board", at: Date.now(), usageBase: { providerThreadId: "sess-source", total: sourceTotal } };
    const finished: Row[] = [
      { seq: 31, type: "item/completed", scope: inTurn("c1"), data: { item: { type: "agentMessage", text: "Nothing changed." } } },
      { seq: 32, type: "turn/completed", scope: inTurn("c1"), data: {}, createdAt: Date.now() },
    ];
    const { copies, line, putAways } = await setup({ seed: { "copy:thr_copy01": record }, copyEvents: [...codexCopyEvents(), ...finished] });
    await copies.ready;
    await vi.waitFor(() => expect(putAways()).toBe(1));
    expect(line()).toMatchObject({ provider: "codex", ...codexFields });
  });

  it("is written with fixed codes when bb's reads fail, and the copy is put away all the same", async () => {
    const { host, copies, idle, line, putAways } = await setup();
    await copies.run("thr_source", "update", "board");
    host.harness.sdk.stub("threads.events.list", async () => {
      throw new Error("HTTP 500: something private");
    });
    await idle();
    expect(line()).toMatchObject({ usage: null, usage_error: "read_failed", model: null, effort: null, model_error: "read_failed" });
    expect(putAways()).toBe(1);
  });

  it("failing to be written does not keep the copy", async () => {
    mkdirSync(log, { recursive: true });
    const { copies, warns, idle, putAways } = await setup();
    await copies.run("thr_source", "update", "board");
    await idle();
    expect(warns.some((warn) => warn.startsWith("copy: could not log thr_copy01's token usage"))).toBe(true);
    expect(putAways()).toBe(1);
  });

  it("names a Status or Ultrastatus copy's role board, its purpose apart, and is written before the copy is archived", async () => {
    const { host, copies, idle, line, atPutAway } = await setup();
    await copies.run("thr_source", "report", "ultra");
    await idle();
    expect(line()).toMatchObject({ role: "board", purpose: "ultra", ...codexFields });
    expect(host.harness.sdk.callsTo("threads.archive")).toHaveLength(1);
    expect(atPutAway).toEqual([true]);
  });

  it("logs ids only and stays far below 4 KB", async () => {
    const { copies, events, idle, line } = await setup();
    events.thr_copy01![0] = requested(1, "m".repeat(10_000), "free text, not an id");
    await copies.run("thr_source", "update", "board");
    await idle();
    expect(line()).toMatchObject({ model: null, model_error: "not_found" });
    expect(readFileSync(log).byteLength).toBeLessThan(4096);
  });
});

