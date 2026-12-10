// What a copy's model calls cost, logged as it is put away: one `kind: "usage"` line per copy in the
// model chooser's log (`MODEL_CHOOSER_LOG`), ids and numbers only, read before the copy is deleted.
//
// bb keeps token counts in `thread/tokenUsage/updated` events: `total` is cumulative for the provider
// session, `last` the newest report's own share. A Claude Code fork starts a new session, so its total
// is the copy's use. Another provider's fork (Codex) starts at the source's total, so the copy's use is
// the newest total less what came before its first report (that report's `total − last`). bb drops all
// but the newest report once a thread is idle, so the first one is noted while the copy runs.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";

const USAGE_EVENT = "thread/tokenUsage/updated";
/** The longest the reads may hold up putting a copy away, all together. */
export const PUT_AWAY_READ_MS = 1_500;
/** The longest any read of a copy's reports may take, so nothing waiting behind it is stuck. */
const REPORTS_READ_MS = 5_000;
/** The most events bb lists in one call; a full page may have cut the oldest reports off. */
const REPORT_PAGE = 100;
/** The longest model or effort id logged, so a line stays far below 4 KB and its append whole. */
const MAX_ID = 200;

/** Why a line has no numbers: fixed codes, never an error's text. */
type UsageReason = "timeout" | "read_failed" | "no_reports" | "first report not seen" | "bad_counts";
class UsageError extends Error {
  constructor(readonly reason: UsageReason) {
    super(reason);
  }
}

const countsSchema = z.object({
  totalTokens: z.number(),
  inputTokens: z.number(),
  cachedInputTokens: z.number(),
  cacheReadInputTokens: z.number().optional(),
  cacheWriteInputTokens: z.number().optional(),
  outputTokens: z.number(),
});
type Counts = z.infer<typeof countsSchema>;
const reportSchema = z.object({ total: countsSchema, last: countsSchema });
type Report = z.infer<typeof reportSchema> & { seq: number };
/**
 * What is noted of a running copy: its session's total before its first report, and each report's input by
 * seq. `missed`: the first report was gone before it was noted, so no later one stands in for it.
 */
const stateSchema = z.object({ before: countsSchema.nullable(), calls: z.record(z.string(), z.number()), missed: z.boolean().default(false) });
type State = z.infer<typeof stateSchema>;

export function usageLogPath(): string {
  return process.env.MODEL_CHOOSER_LOG || path.join(homedir(), ".local", "state", "vaskeladden", "model-chooser", "choices.jsonl");
}

function subtract(total: Counts, before: Counts): Counts {
  const optional = (a: number | undefined, b: number | undefined) => (a === undefined || b === undefined ? undefined : a - b);
  return {
    totalTokens: total.totalTokens - before.totalTokens,
    inputTokens: total.inputTokens - before.inputTokens,
    cachedInputTokens: total.cachedInputTokens - before.cachedInputTokens,
    cacheReadInputTokens: optional(total.cacheReadInputTokens, before.cacheReadInputTokens),
    cacheWriteInputTokens: optional(total.cacheWriteInputTokens, before.cacheWriteInputTokens),
    outputTokens: total.outputTokens - before.outputTokens,
  };
}

/**
 * The log's token fields. Providers differ in whether `inputTokens` includes the cached ones (Codex does,
 * Claude Code doesn't), which `totalTokens` tells; `input_tokens` always includes them.
 */
export function tokenFields(used: Counts) {
  const { totalTokens, inputTokens: input, cachedInputTokens: cached, outputTokens: output, cacheWriteInputTokens: write } = used;
  if (Object.values(used).some((count) => count !== undefined && count < 0)) throw new UsageError("bad_counts");
  const includesCached = totalTokens === input + output;
  if (!includesCached && totalTokens !== input + cached + output) throw new UsageError("bad_counts");
  return {
    input_tokens: includesCached ? input : input + cached,
    cached_input_tokens: used.cacheReadInputTokens ?? cached - (write ?? 0),
    cache_write_tokens: write ?? null,
    output_tokens: output,
  };
}

/** `state` with these reports noted; `cut`: bb may have older ones than the first of them. */
function noted(state: State | null, reports: readonly Report[], cut: boolean): State {
  const calls = { ...state?.calls };
  for (const report of reports) calls[report.seq] = report.last.inputTokens;
  let before = state?.before ?? null;
  const missed = state?.missed === true || (before === null && cut);
  const first = reports[0];
  if (before === null && !missed && first !== undefined) before = subtract(first.total, first.last);
  return { before, calls, missed };
}

function within<T>(read: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new UsageError("timeout")), ms);
    read.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

export function createUsageLog(bb: BbPluginApi) {
  /** Copies from before this start: their first report may have come while nothing noted it. */
  const restored = new Set<string>();
  /** Copies whose line is read and not yet written, so each gets one. */
  const logged = new Set<string>();
  const chains = new Map<string, Promise<unknown>>();
  /** copy id → the noting that waits for its turn: a burst of events adds no second one. */
  const queued = new Map<string, Promise<void>>();
  const stateKey = (copyId: string) => `copyUsage:${copyId}`;
  const error = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

  /** Runs `task` after every earlier one for this copy. */
  function serial<T>(copyId: string, task: () => Promise<T>): Promise<T> {
    const next = (chains.get(copyId) ?? Promise.resolve()).then(task, task);
    const tail = next.catch(() => undefined);
    chains.set(copyId, tail);
    void tail.then(() => chains.get(copyId) === tail && chains.delete(copyId));
    return next;
  }

  /** The copy's usage reports bb still has, oldest first; `cut` when there may be older ones. */
  async function reportsOf(copyId: string): Promise<{ reports: Report[]; cut: boolean }> {
    const events = await within(bb.sdk.threads.events.list({ threadId: copyId, types: [USAGE_EVENT], order: "desc", limit: String(REPORT_PAGE) }), REPORTS_READ_MS);
    const reports = [...events].reverse().flatMap((event) => {
      if (event.type !== USAGE_EVENT) return [];
      const parsed = reportSchema.safeParse((event.data as { tokenUsage?: unknown } | null)?.tokenUsage);
      return parsed.success ? [{ ...parsed.data, seq: event.seq }] : [];
    });
    return { reports, cut: events.length >= REPORT_PAGE };
  }

  /** What is noted of the copy; a copy from before this start with no first report noted has missed it. */
  async function stateOf(copyId: string): Promise<State | null> {
    const parsed = stateSchema.safeParse(await bb.storage.kv.get(stateKey(copyId)));
    const state = parsed.success ? parsed.data : null;
    if (restored.has(copyId) && (state?.before ?? null) === null) return { before: null, calls: state?.calls ?? {}, missed: true };
    return state;
  }

  /** Drops what was noted of the copy, after any noting under way, so none stores it again. */
  function forget(copyId: string): Promise<void> {
    return serial(copyId, async () => {
      await bb.storage.kv.delete(stateKey(copyId)).catch(() => {});
      restored.delete(copyId);
      logged.delete(copyId);
    });
  }

  async function used(copyId: string, providerId: string) {
    const { reports, cut } = await reportsOf(copyId);
    const newest = reports.at(-1);
    if (newest === undefined) throw new UsageError("no_reports");
    // One report per turn, not per model call: the calls are not known.
    if (providerId === "claude-code") return { calls: null, ...tokenFields(newest.total) };
    const stored = await stateOf(copyId);
    if (stored === null) throw new UsageError("first report not seen");
    const state = noted(stored, reports, cut);
    if (state.before === null) throw new UsageError("first report not seen");
    const tokens = tokenFields(subtract(newest.total, state.before));
    // Codex reports once per model call; the count holds only when the noted calls add up to the total.
    const inputs = Object.values(state.calls);
    const complete = providerId === "codex" && inputs.reduce((sum, input) => sum + input, 0) === tokens.input_tokens;
    return { calls: complete ? inputs.length : null, ...tokens };
  }

  return {
    /** A copy known from before this start. */
    restore(copyId: string): void {
      restored.add(copyId);
    },
    /** A running copy's events arrived: notes its usage reports while bb still has them. Claude Code needs none. */
    follow(copyId: string, providerId: string): Promise<void> {
      if (providerId === "claude-code") return Promise.resolve();
      const waiting = queued.get(copyId);
      if (waiting !== undefined) return waiting;
      const next = serial(copyId, async () => {
        // Under way: events from here on need another noting.
        queued.delete(copyId);
        if (logged.has(copyId)) return;
        const stored = await stateOf(copyId);
        if (stored?.missed === true) return;
        const { reports, cut } = await reportsOf(copyId);
        const state = noted(stored, reports, cut);
        if (JSON.stringify(state) !== JSON.stringify(stored)) await bb.storage.kv.set(stateKey(copyId), state);
      });
      queued.set(copyId, next);
      return next;
    },
    /** The copy's log line, read while the copy still exists; null when it was read before. Never throws. */
    async read(copyId: string, providerId: string, copy: { sourceId: string; purpose: string }): Promise<string | null> {
      if (logged.has(copyId)) return null;
      logged.add(copyId);
      const deadline = Date.now() + PUT_AWAY_READ_MS;
      const readUsage = serial(copyId, async () => {
        // Its turn came too late: the copy is being put away without it.
        if (Date.now() >= deadline) throw new UsageError("timeout");
        return used(copyId, providerId);
      });
      const [usage, options] = await Promise.allSettled([
        within(readUsage, PUT_AWAY_READ_MS),
        within((async () => bb.sdk.threads.defaultExecutionOptions({ threadId: copyId }))(), PUT_AWAY_READ_MS),
      ]);
      if (usage.status === "rejected") bb.log.warn(`copy: could not read ${copyId}'s token usage: ${error(usage.reason)}`);
      if (options.status === "rejected") bb.log.warn(`copy: could not read ${copyId}'s model: ${error(options.reason)}`);
      const execution = options.status === "fulfilled" ? options.value : null;
      return JSON.stringify({
        kind: "usage",
        ts: new Date().toISOString(),
        role: copy.purpose,
        purpose: copy.purpose,
        copy_id: copyId,
        source_thread: copy.sourceId,
        provider: providerId,
        model: execution?.model.slice(0, MAX_ID) ?? null,
        effort: execution?.reasoningLevel.slice(0, MAX_ID) ?? null,
        ...(usage.status === "fulfilled" ? usage.value : { usage: null, usage_error: usage.reason instanceof UsageError ? usage.reason.reason : "read_failed" }),
      });
    },
    /** Appends a line `read` made and drops what was noted of the copy. Never throws. */
    async write(copyId: string, line: string): Promise<void> {
      try {
        const file = usageLogPath();
        await mkdir(path.dirname(file), { recursive: true });
        await appendFile(file, `${line}\n`, { flag: "a" });
      } catch (cause) {
        bb.log.warn(`copy: could not log ${copyId}'s token usage: ${error(cause)}`);
      }
      await forget(copyId);
    },
    /** Drops what was noted of a copy that is gone. */
    forget,
  };
}
