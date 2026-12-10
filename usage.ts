// What a copy's model calls cost, logged before it is put away: one `kind: "usage"` line per copy in the
// model chooser's log (`MODEL_CHOOSER_LOG`). Ids, model names and numbers only.
//
// bb keeps token counts in `thread/tokenUsage/updated` events: `total` is cumulative for the provider
// session, `last` the newest report's own share. bb prunes all but a thread's newest report, so a copy's use
// is its newest total less where its session's total stood when it was forked:
// - nothing, when the session started at that report (`total` = `last`), or is a new one (a Claude Code
//   fork: its session id is not the source's);
// - the source's newest total, read just before the fork while the source was idle (`baseOf`), when the
//   fork carries its source's total on (a Codex fork) or continues the source's session.
// What can't be shown that way is logged as `usage: null` with a reason code, never a guess.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";

const USAGE_EVENT = "thread/tokenUsage/updated";
/** The longest the reads before a fork, or before putting a copy away, may take. */
export const READ_MS = 1_500;
/** The longest the append may hold up putting a copy away. */
export const WRITE_MS = 500;
/** The most events bb lists in one call. */
const PAGE = 100;
/** A model or effort id as it is logged; anything else is not logged. */
const ID = /^[\w.:/@+-]{1,100}$/;

/** Why a line has no numbers, or no model: fixed codes, never an error's text. */
export type UsageReason = "timeout" | "read_failed" | "no_reports" | "no_baseline" | "bad_counts" | "unsupported_provider" | "not_found";
class UsageError extends Error {
  constructor(readonly reason: UsageReason) {
    super(reason);
  }
}
const reasonOf = (cause: unknown): UsageReason => (cause instanceof UsageError ? cause.reason : "read_failed");

const count = z.number().nonnegative();
const countsSchema = z.object({
  totalTokens: count,
  inputTokens: count,
  cachedInputTokens: count,
  cacheReadInputTokens: count.optional(),
  cacheWriteInputTokens: count.optional(),
  outputTokens: count,
});
type Counts = z.infer<typeof countsSchema>;
const reportSchema = z.object({ providerThreadId: z.string(), tokenUsage: z.object({ total: countsSchema, last: countsSchema }) });
/** Where the source's session total stood just before the fork. */
export const usageBaseSchema = z.object({ providerThreadId: z.string(), total: countsSchema });
export type UsageBase = z.infer<typeof usageBaseSchema>;

type Row = { type: string; seq: number; scope?: unknown; data?: unknown };

export function usageLogPath(): string {
  return process.env.MODEL_CHOOSER_LOG || path.join(homedir(), ".local", "state", "vaskeladden", "model-chooser", "choices.jsonl");
}

const turnOf = (event: Row): string | null => {
  const scope = event.scope as { kind?: unknown; turnId?: unknown } | null | undefined;
  return scope?.kind === "turn" && typeof scope.turnId === "string" ? scope.turnId : null;
};
/** A turn of the thread's own: a subagent's turn names the tool call that started it. */
const isRootStart = (event: Row) => event.type === "turn/started" && (event.data as { parentToolCallId?: unknown } | null)?.parentToolCallId == null;

/**
 * The newest report of a turn of the thread's own (not a subagent's), from a page of its `turn/started` and
 * usage events, newest first; throws when there is none or its turn can't be told from the page.
 */
function newestRootReport(events: readonly Row[]): { seq: number; turnId: string; providerThreadId: string; total: Counts; last: Counts } {
  const roots = new Set(events.filter(isRootStart).map(turnOf));
  const nested = new Set(events.filter((event) => event.type === "turn/started" && !isRootStart(event)).map(turnOf));
  for (const event of events) {
    if (event.type !== USAGE_EVENT) continue;
    const turnId = turnOf(event);
    if (turnId !== null && nested.has(turnId)) continue;
    if (turnId === null || !roots.has(turnId)) throw new UsageError("no_reports");
    // The report the result rests on: a malformed one is not skipped for an older one.
    const parsed = reportSchema.safeParse(event.data);
    if (!parsed.success) throw new UsageError("bad_counts");
    return { seq: event.seq, turnId, providerThreadId: parsed.data.providerThreadId, ...parsed.data.tokenUsage };
  }
  throw new UsageError("no_reports");
}

const same = (a: Counts, b: Counts) => (Object.keys(countsSchema.shape) as (keyof Counts)[]).every((key) => a[key] === b[key]);

/** The log's token fields for `total − base`; throws `bad_counts` for counts that don't add up or go below zero. */
export function tokenFields(total: Counts, base: Counts | null) {
  const minus = (a: number | undefined, b: number | undefined): number | null => (a === undefined ? null : base === null ? a : b === undefined ? null : a - b);
  const used = {
    total: minus(total.totalTokens, base?.totalTokens),
    input: minus(total.inputTokens, base?.inputTokens),
    cached: minus(total.cachedInputTokens, base?.cachedInputTokens),
    read: minus(total.cacheReadInputTokens, base?.cacheReadInputTokens),
    write: minus(total.cacheWriteInputTokens, base?.cacheWriteInputTokens),
    output: minus(total.outputTokens, base?.outputTokens),
  };
  if (Object.values(used).some((value) => value !== null && value < 0)) throw new UsageError("bad_counts");
  const { input, cached, output } = used as { input: number; cached: number; output: number };
  // Providers differ in whether `inputTokens` includes the cached ones (Codex does, Claude Code doesn't): the total says which.
  const includesCached = used.total === input + output;
  if (!includesCached && used.total !== input + cached + output) throw new UsageError("bad_counts");
  // The cache split only as bb gives it: never made up from the combined count.
  return { input_tokens: includesCached ? input : input + cached, cached_input_tokens: used.read, cache_write_tokens: used.write, output_tokens: output };
}

function within<T>(read: () => Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new UsageError("timeout")), ms);
    read()
      .then(resolve, reject)
      .finally(() => clearTimeout(timer));
  });
}

/** A copy as its line names it, with where its source's total stood at the fork (or why that is not known). */
export type UsageCopy = { sourceId: string; purpose: string; usageBase: UsageBase | null; usageBaseMissing: string | null };

export function createUsageLog(bb: BbPluginApi) {
  const error = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));
  type Types = Parameters<typeof bb.sdk.threads.events.list>[0]["types"];
  const page = async (threadId: string, types: Types): Promise<Row[]> => bb.sdk.threads.events.list({ threadId, types, order: "desc", limit: String(PAGE) });

  /** The copy's use: its newest report less where its session stood at the fork. */
  async function usedBy(copyId: string, providerId: string, copy: UsageCopy) {
    const report = newestRootReport(await page(copyId, [USAGE_EVENT, "turn/started"]));
    const base = copy.usageBase;
    let from: Counts | null;
    if (same(report.total, report.last)) from = null;
    else if (base === null) throw new UsageError("no_baseline");
    else if (base.providerThreadId === report.providerThreadId || providerId === "codex") from = base.total;
    else if (providerId === "claude-code") from = null;
    else throw new UsageError("unsupported_provider");
    return tokenFields(report.total, from);
  }

  /** The model that ran the copy's turn (a fallback's, else the one it was sent with) and its effort. */
  async function modelOf(copyId: string): Promise<{ model: string; effort: string | null }> {
    const events = await page(copyId, ["provider/modelFallback", "client/turn/requested"]);
    const fallback = events.find((event) => event.type === "provider/modelFallback");
    const execution = events
      .filter((event) => event.type === "client/turn/requested")
      .map((event) => (event.data as { execution?: { model?: unknown; reasoningLevel?: unknown } } | null)?.execution)
      .find((found) => found !== undefined);
    const id = (value: unknown) => (typeof value === "string" && ID.test(value) ? value : null);
    const model = id((fallback?.data as { fallbackModel?: unknown } | null)?.fallbackModel) ?? id(execution?.model);
    if (model === null) throw new UsageError("not_found");
    return { model, effort: id(execution?.reasoningLevel) };
  }

  return {
    /**
     * Where the source's session total stands now, read just before it is forked: only while it is idle,
     * from the report of its newest turn, with no clear since. Never throws; says why it is not known.
     */
    async baseOf(sourceId: string): Promise<{ usageBase: UsageBase | null; usageBaseMissing: string | null }> {
      try {
        return await within(async () => {
          const thread = await bb.sdk.threads.get({ threadId: sourceId });
          if (thread.status !== "idle") return { usageBase: null, usageBaseMissing: "source_busy" };
          const events = await page(sourceId, [USAGE_EVENT, "turn/started", "thread/context/cleared"]);
          const report = newestRootReport(events);
          const newestTurn = events.find(isRootStart);
          if (newestTurn === undefined || turnOf(newestTurn) !== report.turnId) return { usageBase: null, usageBaseMissing: "no_reports" };
          if (events.some((event) => event.type === "thread/context/cleared" && event.seq > report.seq)) return { usageBase: null, usageBaseMissing: "cleared" };
          return { usageBase: { providerThreadId: report.providerThreadId, total: report.total }, usageBaseMissing: null };
        }, READ_MS);
      } catch (cause) {
        return { usageBase: null, usageBaseMissing: reasonOf(cause) };
      }
    },

    /** Reads the copy's use and model and appends its line, within READ_MS + WRITE_MS. Never throws. */
    async log(copyId: string, providerId: string, copy: UsageCopy): Promise<void> {
      const [usage, model] = await Promise.allSettled([within(() => usedBy(copyId, providerId, copy), READ_MS), within(() => modelOf(copyId), READ_MS)]);
      if (usage.status === "rejected") {
        const atFork = reasonOf(usage.reason) === "no_baseline" && copy.usageBaseMissing !== null ? ` (${copy.usageBaseMissing} at the fork)` : "";
        bb.log.warn(`copy: could not read ${copyId}'s token usage: ${reasonOf(usage.reason)}${atFork}`);
      }
      if (model.status === "rejected") bb.log.warn(`copy: could not read ${copyId}'s model: ${reasonOf(model.reason)}`);
      const line = JSON.stringify({
        kind: "usage",
        ts: new Date().toISOString(),
        // The chooser's role; `purpose` tells a board update, a Status and an Ultrastatus apart.
        role: "board",
        purpose: copy.purpose,
        copy_id: copyId,
        source_thread: copy.sourceId,
        provider: ID.test(providerId) ? providerId : null,
        ...(model.status === "fulfilled" ? model.value : { model: null, effort: null, model_error: reasonOf(model.reason) }),
        // bb keeps only the newest report, so how many model calls a copy made is not known.
        calls: null,
        ...(usage.status === "fulfilled" ? usage.value : { usage: null, usage_error: reasonOf(usage.reason) }),
      });
      try {
        await within(async () => {
          const file = usageLogPath();
          await mkdir(path.dirname(file), { recursive: true });
          await appendFile(file, `${line}\n`, { flag: "a" });
        }, WRITE_MS);
      } catch (cause) {
        bb.log.warn(`copy: could not log ${copyId}'s token usage: ${error(cause)}`);
      }
    },
  };
}
