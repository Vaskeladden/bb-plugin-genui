// Background copies: hidden forks of a thread that write its status board, so
// the thread's own agent is never interrupted for a status.
//
// A copy clones the thread's conversation up to its last finished turn, runs
// one request (bring the board up to date, a Status, an Ultrastatus) in the
// same folder, publishes to the thread's board (show_board and the CLI follow
// `sourceOf`) and is put away when it goes idle: a board copy deleted, a
// Status or Ultrastatus copy archived so its report can still be read. After a
// turn of a thread a person reads, one copy updates its board, at most once per
// BOARD_GAP_MS: a turn that ends sooner, or while a copy for that thread still
// runs, gets one update when the gap is over, which covers every turn since.
// Each copy re-reads the whole conversation, so the gap is what keeps a busy
// thread from costing a copy per turn.
// A thread whose agent can't be forked (bb refuses the fork) keeps doing its
// board itself: `canCopy` says so, and the instructions follow it.
// Claude Code writes a fork as a new session, a full copy of the conversation
// in ~/.claude/projects/<folder>/<session id>.jsonl (and a <session id>/ folder
// beside it), which deleting the thread leaves behind. A deleted board copy's
// session is deleted with it: one per turn would fill the disk. A Status or
// Ultrastatus copy is archived, so its session stays.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { lstat, readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { BOARD_COPY_CHANNEL } from "./board-channel";
import { BOARD_COPY_REQUEST } from "./instructions";

export const COPY_PURPOSES = ["board", "status", "ultra"] as const;
export type CopyPurpose = (typeof COPY_PURPOSES)[number];

/** A thread id as bb writes it; a copy's source comes from thread metadata, which anyone can write. */
export const THREAD_ID = /^thr_[a-z0-9]{3,40}$/;

const TITLES: Record<CopyPurpose, string> = {
  board: "Board update (background copy)",
  status: "Status (background copy)",
  ultra: "Ultrastatus (background copy)",
};

/** A copy that never went idle (its agent died, bb restarted) stops blocking the next one after this long. */
export const COPY_STALE_MS = 30 * 60_000;
/** The shortest time between two board updates of one thread. */
export const BOARD_GAP_MS = 10 * 60_000;
/** How long a refused fork keeps a thread on doing its board itself before it is tried again. */
export const NO_COPY_MS = 24 * 60 * 60_000;

const recordSchema = z.object({ sourceId: z.string().regex(THREAD_ID), purpose: z.enum(COPY_PURPOSES), at: z.number() });
/** The longest copy report kept for "Your next move"; a report is far shorter. */
export const COPY_REPORT_MAX = 40_000;
const reportSchema = z.object({ copyId: z.string(), at: z.number(), text: z.string() });
/** A Status or Ultrastatus copy's reply, kept until the thread's own agent replies again. */
export type CopyReport = z.infer<typeof reportSchema>;
type CopyRecord = z.infer<typeof recordSchema>;

export type CopyResult = { ok: true; copyId: string } | { ok: false; message: string };

/** A Claude Code session id. */
export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The provider whose forks leave a session file behind. */
const CLAUDE_CODE = "claude-code";
/** The thread events that name a thread's provider session. */
const SESSION_EVENTS = ["thread/identity", "turn/started"] as const;

/**
 * What to delete of a board copy's Claude Code session: each `<folder>/<session id>.jsonl` found in
 * `projectsDir`, and the `<session id>/` folder beside it. Nothing when `sessionId` is not a session id or
 * is one the source thread has used; never a path that is not exactly one folder below `projectsDir`.
 */
export function sessionLeftovers(projectsDir: string, sessionId: string, sourceSessionIds: ReadonlySet<string>, foundFiles: readonly string[]): string[] {
  if (!SESSION_ID.test(sessionId) || sourceSessionIds.has(sessionId)) return [];
  const root = path.resolve(projectsDir);
  const paths: string[] = [];
  for (const found of foundFiles) {
    const file = path.resolve(found);
    const parts = path.relative(root, file).split(path.sep);
    if (parts.length !== 2 || parts[0] === "" || parts[0] === "." || parts[0] === ".." || parts[1] !== `${sessionId}.jsonl`) continue;
    paths.push(file, path.join(root, parts[0], sessionId));
  }
  return paths;
}

/** The session files `<folder>/<session id>.jsonl` one folder below `projectsDir`; plain files only. */
async function findSessionFiles(projectsDir: string, sessionId: string): Promise<string[]> {
  const found: string[] = [];
  for (const folder of await readdir(projectsDir, { withFileTypes: true })) {
    if (!folder.isDirectory()) continue;
    const file = path.join(projectsDir, folder.name, `${sessionId}.jsonl`);
    if ((await lstat(file).catch(() => null))?.isFile() === true) found.push(file);
  }
  return found;
}

/** Bytes under a path, symlinks not followed; 0 when it does not exist. */
async function bytesOf(target: string): Promise<number> {
  const info = await lstat(target).catch(() => null);
  if (info === null) return 0;
  if (!info.isDirectory()) return info.size;
  let total = 0;
  for (const name of await readdir(target)) total += await bytesOf(path.join(target, name));
  return total;
}

export function createCopies(
  bb: BbPluginApi,
  {
    isPersonThread,
    claudeProjectsDir = path.join(homedir(), ".claude", "projects"),
  }: { isPersonThread: (threadId: string) => boolean; claudeProjectsDir?: string },
) {
  /** copy id → its record; mirrored in kv so a reload still knows its copies. */
  const known = new Map<string, CopyRecord>();
  /** source id → the copy running for it and when it started. */
  const running = new Map<string, { copyId: string; at: number }>();
  /** Sources whose turn ended while their copy ran: one more board update after it. */
  const again = new Set<string>();
  /** source id → when its last board copy started. */
  const lastBoard = new Map<string, number>();
  /** source id → the timer of its board update due when the gap is over; mirrored in kv so a reload keeps it. */
  const due = new Map<string, ReturnType<typeof setTimeout>>();
  /** source id → when bb last refused to fork it. */
  const refused = new Map<string, number>();
  const copyKey = (id: string) => `copy:${id}`;
  const refusedKey = (id: string) => `noCopy:${id}`;
  const dueKey = (id: string) => `boardDue:${id}`;
  const reportKey = (id: string) => `copyReport:${id}`;
  const error = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

  async function recordOf(copyId: string): Promise<CopyRecord | null> {
    const cached = known.get(copyId);
    if (cached !== undefined) return cached;
    const parsed = recordSchema.safeParse(await bb.storage.kv.get(copyKey(copyId)));
    if (!parsed.success) return null;
    known.set(copyId, parsed.data);
    return parsed.data;
  }

  /** The provider session ids a thread's events name; empty when none. */
  async function sessionIdsOf(threadId: string): Promise<Set<string>> {
    const events = await bb.sdk.threads.events.list({ threadId, types: [...SESSION_EVENTS], order: "desc", limit: "1000" });
    const ids = new Set<string>();
    for (const event of events) {
      const id = (event.data as { providerThreadId?: unknown } | null)?.providerThreadId;
      if (typeof id === "string") ids.add(id);
    }
    return ids;
  }

  /** A board copy's Claude Code session ids, read while the copy still exists; null when it has none to delete. */
  async function copySessionIds(copyId: string, providerId: string): Promise<Set<string> | null> {
    if (providerId !== CLAUDE_CODE) return null;
    try {
      const ids = await sessionIdsOf(copyId);
      return ids.size === 0 ? null : ids;
    } catch (cause) {
      bb.log.warn(`copy: could not read ${copyId}'s session id, its session file stays: ${error(cause)}`);
      return null;
    }
  }

  /** Deletes a deleted board copy's session files; never the source's, and never throws. */
  async function deleteSessions(copyId: string, sourceId: string, sessionIds: ReadonlySet<string>): Promise<void> {
    try {
      // The source's own session ids: a copy that reused one of them (no fork of the session) keeps it.
      const sourceIds = await sessionIdsOf(sourceId);
      for (const sessionId of sessionIds) {
        if (!SESSION_ID.test(sessionId) || sourceIds.has(sessionId)) continue;
        const paths = sessionLeftovers(claudeProjectsDir, sessionId, sourceIds, await findSessionFiles(claudeProjectsDir, sessionId));
        if (paths.length === 0) continue;
        let bytes = 0;
        for (const target of paths) {
          const size = await bytesOf(target);
          await rm(target, { recursive: true, force: true });
          bytes += size;
        }
        bb.log.info(`copy: deleted ${copyId}'s Claude session ${sessionId}, ${bytes} bytes freed`);
      }
    } catch (cause) {
      bb.log.warn(`copy: could not delete ${copyId}'s Claude session file: ${error(cause)}`);
    }
  }

  async function run(sourceId: string, text: string, purpose: CopyPurpose): Promise<CopyResult> {
    if (!THREAD_ID.test(sourceId)) return { ok: false, message: `not a thread id: ${sourceId}` };
    let copyId: string;
    try {
      const copy = await bb.sdk.threads.fork({
        sourceThreadId: sourceId,
        visibility: "hidden",
        lifecycleOwnerThreadId: sourceId,
        title: TITLES[purpose],
        pluginMetadata: { copyOf: sourceId, purpose },
        input: [{ type: "text", text, mentions: [] }],
      });
      copyId = copy.id;
    } catch (cause) {
      const at = Date.now();
      refused.set(sourceId, at);
      await bb.storage.kv.set(refusedKey(sourceId), { at }).catch(() => {});
      bb.log.warn(`copy: could not fork ${sourceId} for ${purpose}: ${error(cause)}`);
      return { ok: false, message: error(cause) };
    }
    const record = { sourceId, purpose, at: Date.now() };
    known.set(copyId, record);
    running.set(sourceId, { copyId, at: record.at });
    if (purpose === "board") lastBoard.set(sourceId, record.at);
    bb.realtime.publish(BOARD_COPY_CHANNEL, { threadId: sourceId });
    refused.delete(sourceId);
    await bb.storage.kv.set(copyKey(copyId), record);
    await bb.storage.kv.delete(refusedKey(sourceId)).catch(() => {});
    return { ok: true, copyId };
  }

  /**
   * One board update for a thread whose turn ended: now, or when the gap since its last one is over,
   * or after the copy that still runs for it. One planned update covers every turn before it.
   */
  async function updateBoard(sourceId: string): Promise<void> {
    if (due.has(sourceId)) return;
    const busy = running.get(sourceId);
    if (busy !== undefined && Date.now() - busy.at < COPY_STALE_MS) {
      again.add(sourceId);
      return;
    }
    running.delete(sourceId);
    const at = (lastBoard.get(sourceId) ?? 0) + BOARD_GAP_MS;
    if (at > Date.now()) {
      await planBoard(sourceId, at);
      return;
    }
    await run(sourceId, BOARD_COPY_REQUEST, "board");
  }

  async function planBoard(sourceId: string, at: number): Promise<void> {
    if (due.has(sourceId)) return;
    const timer = setTimeout(() => {
      due.delete(sourceId);
      void (async () => {
        try {
          await bb.storage.kv.delete(dueKey(sourceId));
          if (!canCopy(sourceId)) return;
          // The thread may have been archived or deleted while the update waited.
          const thread = await bb.sdk.threads.get({ threadId: sourceId });
          if (thread.archivedAt !== null) return;
          await updateBoard(sourceId);
        } catch (cause) {
          bb.log.warn(`copy: planned board update of ${sourceId} failed: ${error(cause)}`);
        }
      })();
    }, Math.max(0, at - Date.now()));
    due.set(sourceId, timer);
    await bb.storage.kv.set(dueKey(sourceId), { at }).catch(() => {});
  }

  bb.events.on("thread.idle", async ({ thread, lastAssistantText }) => {
    try {
      const record = await recordOf(thread.id);
      if (record !== null) {
        // A copy created with its request never idles before that request has run; an empty
        // reply (only tool calls) still ends it.
        if (lastAssistantText === null && Date.now() - record.at < 5_000) return;
        // A Status or Ultrastatus report asks in the source's "Your next move" until its own agent replies.
        const report = (lastAssistantText ?? "").trim();
        if (record.purpose !== "board" && report !== "") {
          await bb.storage.kv.set(reportKey(record.sourceId), { copyId: thread.id, at: Date.now(), text: report.slice(0, COPY_REPORT_MAX) } satisfies CopyReport);
        }
        if (running.get(record.sourceId)?.copyId === thread.id || (record.purpose !== "board" && report !== "")) {
          if (running.get(record.sourceId)?.copyId === thread.id) running.delete(record.sourceId);
          bb.realtime.publish(BOARD_COPY_CHANNEL, { threadId: record.sourceId });
        }
        // A board copy's session id, read before the copy is deleted, so its session file goes with it.
        const sessionIds = record.purpose === "board" ? await copySessionIds(thread.id, thread.providerId) : null;
        known.delete(thread.id);
        await bb.storage.kv.delete(copyKey(thread.id));
        // A board copy is done once it published: deleted, or one hidden thread would pile up per turn.
        // A Status or Ultrastatus copy is archived: the thread's agent reads its report when the user answers it.
        const done = record.purpose === "board" ? bb.sdk.threads.delete({ threadId: thread.id, childThreadsConfirmed: true }) : bb.sdk.threads.archive({ threadId: thread.id });
        const putAway = await done.then(
          () => true,
          (cause: unknown) => {
            bb.log.warn(`copy: could not put ${thread.id} away: ${error(cause)}`);
            return false;
          },
        );
        if (putAway && sessionIds !== null) await deleteSessions(thread.id, record.sourceId, sessionIds);
        if (again.delete(record.sourceId)) await updateBoard(record.sourceId);
        return;
      }
      // The thread's own agent replied: a copy's report no longer asks.
      if (((await bb.storage.kv.get(reportKey(thread.id))) ?? null) !== null) {
        await bb.storage.kv.delete(reportKey(thread.id));
        bb.realtime.publish(BOARD_COPY_CHANNEL, { threadId: thread.id });
      }
      if (thread.archivedAt !== null || !isPersonThread(thread.id) || !canCopy(thread.id)) return;
      await updateBoard(thread.id);
    } catch (cause) {
      bb.log.warn(`copy: board update after ${thread.id}'s turn failed: ${error(cause)}`);
    }
  });

  /** Whether a background copy keeps this thread's board, as far as known now: false for a while after bb refused to fork it. */
  function canCopy(sourceId: string): boolean {
    const at = refused.get(sourceId);
    return at === undefined || Date.now() - at > NO_COPY_MS;
  }

  // Refusals survive a reload, so a thread that can't be forked keeps its own board instructions,
  // and so do planned updates, so a reload never drops a thread's last turns from its board.
  void (async () => {
    try {
      for (const key of await bb.storage.kv.list("noCopy:")) {
        const parsed = z.object({ at: z.number() }).safeParse(await bb.storage.kv.get(key));
        if (parsed.success) refused.set(key.slice("noCopy:".length), parsed.data.at);
      }
      for (const key of await bb.storage.kv.list("boardDue:")) {
        const parsed = z.object({ at: z.number() }).safeParse(await bb.storage.kv.get(key));
        const sourceId = key.slice("boardDue:".length);
        if (parsed.success && THREAD_ID.test(sourceId)) await planBoard(sourceId, parsed.data.at);
        else await bb.storage.kv.delete(key);
      }
    } catch (cause) {
      bb.log.warn(`copy: could not read the threads that can't be copied or wait for a board update: ${error(cause)}`);
    }
  })();

  bb.onDispose(() => {
    for (const timer of due.values()) clearTimeout(timer);
    due.clear();
  });

  return {
    run,
    canCopy,
    /** The copy working for this thread now (what it does and since when), for the board's loader; null when none runs. */
    activeFor(sourceId: string): { purpose: CopyPurpose; since: number } | null {
      const busy = running.get(sourceId);
      if (busy === undefined || Date.now() - busy.at >= COPY_STALE_MS) return null;
      return { purpose: known.get(busy.copyId)?.purpose ?? "board", since: busy.at };
    },
    /** The newest Status or Ultrastatus report a copy wrote for this thread since its own agent last replied; null when none. */
    async reportFor(sourceId: string): Promise<CopyReport | null> {
      const parsed = reportSchema.safeParse(await bb.storage.kv.get(reportKey(sourceId)));
      return parsed.success ? parsed.data : null;
    },
    /** The thread a copy writes for: its source when `threadId` is a copy, else null. */
    async sourceOf(threadId: string): Promise<string | null> {
      return (await recordOf(threadId))?.sourceId ?? null;
    },
    /** The source of a copy whose session or record this plugin has seen; null otherwise. Synchronous, for instructions. */
    knownSourceOf(threadId: string): string | null {
      return known.get(threadId)?.sourceId ?? null;
    },
    /** Learned from a copy's session before its record is stored (the fork's turn can start first). */
    remember(copyId: string, sourceId: string, purpose: CopyPurpose) {
      if (THREAD_ID.test(sourceId) && !known.has(copyId)) known.set(copyId, { sourceId, purpose, at: Date.now() });
    },
  };
}
