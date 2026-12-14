// Background copies: hidden forks of a thread that write its status board, so
// the thread's own agent is never interrupted for a status.
//
// A copy clones the thread's conversation up to its last finished turn, runs
// one request (bring the board up to date, a Status, an Ultrastatus) in the
// same folder, publishes to the thread's board (show_board and the CLI follow
// `sourceOf`) and is archived when it ends. A Status or Ultrastatus copy stays
// archived, so its report can still be read; a board copy is deleted once it has
// been archived for BOARD_COPY_KEEP_MS (`sweep`). Until then its session file is
// there for whatever counts token use from it, which deleting at once would lose.
// The first reply of a visible thread starts one board copy. Each copy
// re-reads the whole conversation, so later copies wait for a look. After
// each turn the plugin notes, from the turn's events (turn-work.ts), whether
// the work moved: `boardWork:<thread>` in kv holds the seq of the last turn
// read and, while the board is out of date, when its newest work was noted. When the
// user looks at the board (BoardTab: the tab comes on screen, or the window
// comes back to it), `look` forks one copy if the thread is behind, at most
// one per BOARD_GAP_MS; a copy that published or found nothing changed clears
// only work noted before it was forked, so a turn that ended meanwhile stays.
// A thread whose agent can't be forked (bb refuses the fork) keeps doing its
// board itself: `canCopy` says so, and the instructions follow it.
// Claude Code writes a fork as a new session, a full copy of the conversation
// in ~/.claude/projects/<folder>/<session id>.jsonl (and a <session id>/ folder
// beside it), which deleting the thread leaves behind. A deleted board copy's
// session is deleted with it. A Status or Ultrastatus copy is never deleted
// here, so its session stays.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { lstat, readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { BOARD_COPY_CHANNEL, COPY_STALE_MS } from "./board-channel";
import { BOARD_COPY_REQUEST } from "./instructions";
import { TURN_EVENTS, turnsWork, type TurnEvent, type TurnsWork } from "./turn-work";

export const COPY_PURPOSES = ["board", "status", "ultra"] as const;
export type CopyPurpose = (typeof COPY_PURPOSES)[number];

/** A thread id as bb writes it; a copy's source comes from thread metadata, which anyone can write. */
export const THREAD_ID = /^thr_[a-z0-9]{3,40}$/;

const TITLES: Record<CopyPurpose, string> = {
  board: "Board update (background copy)",
  status: "Status (background copy)",
  ultra: "Ultrastatus (background copy)",
};

export { COPY_STALE_MS };
/** The shortest time between two board copies of one thread that the user did not ask for with a button. */
export const BOARD_GAP_MS = 10 * 60_000;
/** How long a refused fork keeps a thread on doing its board itself before it is tried again. */
export const NO_COPY_MS = 24 * 60 * 60_000;
/** How long an archived board copy is kept before it is deleted. */
export const BOARD_COPY_KEEP_MS = 24 * 60 * 60_000;
/** How often archived board copies are looked through; also done when the plugin starts. */
export const SWEEP_EVERY_MS = 60 * 60_000;
const THREAD_PAGE = 200;
/** The background service that deletes old board copies. */
export const SWEEP_SERVICE = "delete-old-board-copies";

/**
 * A copy: the thread it copies, what for, when it was asked for (just before the fork, so it sees every
 * turn noted before then), and whether it published to the source's board.
 */
const recordSchema = z.object({
  sourceId: z.string().regex(THREAD_ID),
  purpose: z.enum(COPY_PURPOSES),
  at: z.number(),
  /** Break ties when the fork and a work mark share a millisecond. */
  seenSeq: z.number().optional(),
  published: z.boolean().default(false),
  /** The board version it last stored: a board version other than that one is not its to overwrite. */
  publishedVersion: z.string().nullable().default(null),
});
/** What of a copy's plugin metadata says it is a board copy, and of which thread. */
const boardMarkerSchema = z.object({ copyOf: z.string().regex(THREAD_ID), purpose: z.literal("board") });
/**
 * A thread's board work: the seq of the last finished turn read, and when work its board doesn't show
 * yet was last noted (null: up to date).
 */
const workSchema = z.object({ checkedSeq: z.number().nullable(), behindAt: z.number().nullable() });
type BoardWork = z.infer<typeof workSchema>;
/** Why a copy was started, in its log line. */
export type CopyReason = "opened-board" | "first-board" | "first-reply" | "button";
/** What a look at the board did. */
export type LookResult =
  | { status: "started" | "current" | "running" | "not-copied" | "archived" }
  | { status: "wait"; retryInMs: number }
  | { status: "failed"; message: string };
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
/** The most events bb lists in one call: a bigger limit is refused («Thread event limit cannot exceed 100»). */
export const EVENT_PAGE = 100;
/** How far back a thread's session ids are read: 50 pages, 5000 turns. */
const MAX_EVENT_PAGES = 50;
/** How far back a thread's turns since its last look are read; more than this counts as work. */
const TURN_PAGES = 3;
/** A board copy's reply when it left the board as it was (BOARD_COPY_REQUEST asks for «Nothing changed»). */
const NOTHING_CHANGED = /^[\s«"'*_]*nothing changed\b/i;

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

/** Waits `ms`, or until `stop` aborts. */
function pause(ms: number, stop: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (stop.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      stop.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    stop.addEventListener("abort", done);
  });
}

export function createCopies(
  bb: BbPluginApi,
  {
    newestBoard,
    claudeProjectsDir = path.join(homedir(), ".claude", "projects"),
  }: { newestBoard: (threadId: string) => Promise<{ at: number } | null>; claudeProjectsDir?: string },
) {
  /** copy id → its record; mirrored in kv so a reload still knows its copies. */
  const known = new Map<string, CopyRecord>();
  /** copy id → the copy, while it runs; restored from kv on start. */
  const running = new Map<string, CopyRecord>();
  /** Sources a board copy is being forked for now: set before the first await, so two looks fork once. */
  const starting = new Set<string>();
  /** Copies whose quick end (no reply within 5 seconds of the fork) is checked again. */
  const rechecks = new Set<ReturnType<typeof setTimeout>>();
  /** source id → when its last board copy started. */
  const lastBoard = new Map<string, number>();
  /** source id → when bb last refused to fork it. */
  const refused = new Map<string, number>();
  /** source id → the tail of its chain of board-work updates, so they never interleave. */
  const chains = new Map<string, Promise<unknown>>();
  const copyKey = (id: string) => `copy:${id}`;
  const refusedKey = (id: string) => `noCopy:${id}`;
  const workKey = (id: string) => `boardWork:${id}`;
  const reportKey = (id: string) => `copyReport:${id}`;
  const error = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));
  const signal = (sourceId: string) => bb.realtime.publish(BOARD_COPY_CHANNEL, { threadId: sourceId });
  const turnIdOf = (event: { scope?: unknown }): string | null => {
    const scope = event.scope as { kind?: unknown; turnId?: unknown } | null | undefined;
    return scope?.kind === "turn" && typeof scope.turnId === "string" ? scope.turnId : null;
  };

  /** The seq of the start of the newest turn that finished, when both are among `events`; null otherwise. */
  function newestFinishedStart(events: readonly TurnEvent[]): number | null {
    let newest: TurnEvent | null = null;
    for (const event of events) if (event.type === "turn/completed" && (newest === null || event.seq > newest.seq)) newest = event;
    if (newest === null) return null;
    const turnId = turnIdOf(newest);
    return events.find((event) => event.type === "turn/started" && turnId !== null && turnIdOf(event) === turnId)?.seq ?? null;
  }

  /** Runs `task` after every earlier one for this source. */
  function serial<T>(sourceId: string, task: () => Promise<T>): Promise<T> {
    const next = (chains.get(sourceId) ?? Promise.resolve()).then(task, task);
    const tail = next.catch(() => undefined);
    chains.set(sourceId, tail);
    void tail.then(() => chains.get(sourceId) === tail && chains.delete(sourceId));
    return next;
  }

  async function recordOf(copyId: string): Promise<CopyRecord | null> {
    const cached = known.get(copyId);
    if (cached !== undefined) return cached;
    const parsed = recordSchema.safeParse(await bb.storage.kv.get(copyKey(copyId)));
    if (!parsed.success) return null;
    known.set(copyId, parsed.data);
    return parsed.data;
  }

  async function workOf(sourceId: string): Promise<BoardWork> {
    const parsed = workSchema.safeParse(await bb.storage.kv.get(workKey(sourceId)));
    return parsed.success ? parsed.data : { checkedSeq: null, behindAt: null };
  }

  async function setWork(sourceId: string, before: BoardWork, after: BoardWork): Promise<void> {
    if (before.checkedSeq === after.checkedSeq && before.behindAt === after.behindAt) return;
    await bb.storage.kv.set(workKey(sourceId), after);
    if ((before.behindAt === null) !== (after.behindAt === null)) signal(sourceId);
  }

  /**
   * Notes what the thread's turns since the last look at its events did for its board: work puts the
   * board out of date, a board the agent published itself brings it up to date, an empty turn changes
   * nothing (turn-work.ts). Returns true for new work from a finished turn.
   */
  function noteTurns(sourceId: string): Promise<boolean> {
    return serial(sourceId, async () => {
      const before = await workOf(sourceId);
      let work: TurnsWork;
      // Read up to the last finished turn: one that started meanwhile is read when it has finished.
      let checkedSeq = before.checkedSeq;
      try {
        const events: TurnEvent[] = [];
        let beforeSeq: number | undefined;
        let complete = false;
        for (let page = 0; page < TURN_PAGES && !complete; page++) {
          const found = await bb.sdk.threads.events.list({
            threadId: sourceId,
            types: [...TURN_EVENTS],
            order: "desc",
            limit: String(EVENT_PAGE),
            ...(beforeSeq === undefined ? {} : { beforeSeq: String(beforeSeq) }),
          });
          events.push(...found);
          const oldest = Math.min(...found.map((event) => event.seq));
          if (found.length < EVENT_PAGE || (before.checkedSeq !== null && oldest <= before.checkedSeq) || (beforeSeq !== undefined && oldest >= beforeSeq)) complete = true;
          // Not looked at before (a new thread, or the first turn after this version): the newest finished turn is enough.
          else if (before.checkedSeq === null && newestFinishedStart(events) !== null) complete = true;
          beforeSeq = oldest;
        }
        const finished = events.filter((event) => event.type === "turn/completed").map((event) => event.seq);
        if (finished.length > 0) checkedSeq = Math.max(checkedSeq ?? -1, ...finished);
        // Only finished turns are read: one still running is read when it has finished.
        const finishedTurns = new Set(events.filter((event) => event.type === "turn/completed").map((event) => turnIdOf(event)));
        const finishedEvents = events.filter((event) => turnIdOf(event) === null || finishedTurns.has(turnIdOf(event)));
        // Not looked at before: from the newest finished turn.
        const after = before.checkedSeq ?? (newestFinishedStart(events) ?? Number.POSITIVE_INFINITY) - 1;
        // More turns since the last look than the pages hold: they did work.
        work = complete ? turnsWork(finishedEvents, after) : "work";
      } catch (cause) {
        bb.log.warn(`copy: could not read ${sourceId}'s last turns, its board counts as out of date: ${error(cause)}`);
        work = "work";
      }
      // Noted now, after the turn ended: a copy forked before now may not have seen it.
      const behindAt = work === "work" ? Date.now() : work === "board" ? null : before.behindAt;
      await setWork(sourceId, before, { checkedSeq, behindAt });
      return work === "work" && checkedSeq !== before.checkedSeq;
    });
  }

  /** The provider session ids a thread's events name; throws when it can't read them all. */
  async function sessionIdsOf(threadId: string): Promise<Set<string>> {
    const ids = new Set<string>();
    let beforeSeq: number | undefined;
    for (let page = 0; page < MAX_EVENT_PAGES; page++) {
      const events = await bb.sdk.threads.events.list({
        threadId,
        types: [...SESSION_EVENTS],
        order: "desc",
        limit: String(EVENT_PAGE),
        ...(beforeSeq === undefined ? {} : { beforeSeq: String(beforeSeq) }),
      });
      for (const event of events) {
        const id = (event.data as { providerThreadId?: unknown } | null)?.providerThreadId;
        if (typeof id === "string") ids.add(id);
      }
      if (events.length < EVENT_PAGE) return ids;
      const oldest = Math.min(...events.map((event) => event.seq));
      // A page that doesn't go further back would loop, or skip events: read no further.
      if (beforeSeq !== undefined && oldest >= beforeSeq) throw new Error(`${threadId}'s events did not page back from seq ${beforeSeq}`);
      beforeSeq = oldest;
    }
    throw new Error(`more than ${MAX_EVENT_PAGES * EVENT_PAGE} session events`);
  }

  /** Deletes a deleted board copy's session files; never the source's, and never throws. */
  async function deleteSessions(copyId: string, sessionIds: ReadonlySet<string>, sourceIds: ReadonlySet<string>): Promise<void> {
    try {
      for (const sessionId of sessionIds) {
        // The source's own session ids: a copy that reused one of them (no fork of the session) keeps it.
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

  /** Forks a copy of `sourceId` that runs `text`; `reason` is logged, so copies can be counted by why they ran. */
  async function run(sourceId: string, text: string, purpose: CopyPurpose, reason: CopyReason): Promise<CopyResult> {
    if (!THREAD_ID.test(sourceId)) return { ok: false, message: `not a thread id: ${sourceId}` };
    // What the copy sees: every turn noted before now. Work noted later stays out of date.
    const seenSeq = purpose === "board" ? (await workOf(sourceId)).checkedSeq : null;
    const at = Date.now();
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
      refused.set(sourceId, Date.now());
      await bb.storage.kv.set(refusedKey(sourceId), { at: Date.now() }).catch(() => {});
      bb.log.warn(`copy: could not fork ${sourceId} for ${purpose}: ${error(cause)}`);
      return { ok: false, message: error(cause) };
    }
    const record: CopyRecord = { sourceId, purpose, at, ...(seenSeq === null ? {} : { seenSeq }), published: false, publishedVersion: null };
    known.set(copyId, record);
    running.set(copyId, record);
    if (purpose === "board") lastBoard.set(sourceId, record.at);
    bb.log.info(`copy: started ${purpose} copy ${copyId} of ${sourceId} (reason: ${reason})`);
    signal(sourceId);
    refused.delete(sourceId);
    await bb.storage.kv.set(copyKey(copyId), record);
    await bb.storage.kv.delete(refusedKey(sourceId)).catch(() => {});
    return { ok: true, copyId };
  }

  /** The newest copy running for a thread, younger than COPY_STALE_MS; null when none. */
  function activeCopy(sourceId: string): CopyRecord | null {
    let newest: CopyRecord | null = null;
    for (const [copyId, record] of running) {
      if (record.sourceId !== sourceId) continue;
      if (Date.now() - record.at >= COPY_STALE_MS) {
        running.delete(copyId);
        continue;
      }
      if (newest === null || record.at > newest.at) newest = record;
    }
    return newest;
  }

  /** Whether a copy that writes the board (a board update or an Ultrastatus) runs or is being forked for the thread; a Status doesn't. */
  function boardBusy(sourceId: string): boolean {
    if (starting.has(sourceId)) return true;
    activeCopy(sourceId);
    return [...running.values()].some((record) => record.sourceId === sourceId && record.purpose !== "status");
  }

  /**
   * The first idle and the empty tab share the same reservation and persistent
   * boardStart mark. Recheck under the reservation in case a slower caller
   * saw the empty board before another copy started and finished.
   */
  async function startFirstBoard(sourceId: string, request: "idle" | "tab" | "button", clearedAt: number | null = null): Promise<CopyResult | null> {
    const key = `boardStart:${sourceId}`;
    const reserved = await serial(sourceId, async () => {
      if (!canCopy(sourceId) || boardBusy(sourceId)) return false;
      if (request !== "button" && clearedAt === null && (await bb.storage.kv.get(key)) !== undefined) return false;
      const newest = await newestBoard(sourceId);
      if (newest !== null && (clearedAt === null || newest.at >= clearedAt)) return false;
      if (request === "idle") {
        const thread = await bb.sdk.threads.get({ threadId: sourceId });
        if (thread.visibility !== "visible" || thread.archivedAt !== null || thread.status !== "idle" || thread.queuedMessageCount > 0) return false;
      }
      starting.add(sourceId);
      return true;
    });
    if (!reserved) return null;
    try {
      const result = await run(sourceId, BOARD_COPY_REQUEST, "board", request === "idle" ? "first-reply" : "first-board");
      if (result.ok) await bb.storage.kv.set(key, { at: Date.now() });
      return result;
    } finally {
      starting.delete(sourceId);
    }
  }

  /**
   * The user looks at the thread's board: one copy brings it up to date when the thread did work since
   * the board's last update, at most one per BOARD_GAP_MS unless the user asked (`explicit`).
   */
  async function look(sourceId: string, explicit: boolean): Promise<LookResult> {
    await ready;
    if (!THREAD_ID.test(sourceId)) return { status: "failed", message: `not a thread id: ${sourceId}` };
    if (!canCopy(sourceId)) return { status: "not-copied" };
    try {
      const thread = await bb.sdk.threads.get({ threadId: sourceId });
      if (thread.archivedAt !== null) return { status: "archived" };
    } catch (cause) {
      return { status: "failed", message: error(cause) };
    }
    // Decided in the source's queue, after the notes of turns that ended before the look and the
    // clearing by copies that ended: the out-of-date mark, the running copies and the start's guard
    // are read and taken together, so no copy ends or starts between.
    const decided = await serial(sourceId, async (): Promise<LookResult | null> => {
      if (!canCopy(sourceId)) return { status: "not-copied" };
      const work = await workOf(sourceId);
      if (!explicit && work.behindAt === null) return { status: "current" };
      if (boardBusy(sourceId)) return { status: "running" };
      // How long until the gap is over, not when: the browser's clock may differ from this one.
      const retryInMs = (lastBoard.get(sourceId) ?? 0) + BOARD_GAP_MS - Date.now();
      if (!explicit && retryInMs > 0) return { status: "wait", retryInMs };
      starting.add(sourceId);
      return null;
    });
    if (decided !== null) return decided;
    try {
      const result = await run(sourceId, BOARD_COPY_REQUEST, "board", explicit ? "button" : "opened-board");
      return result.ok ? { status: "started" } : { status: "failed", message: result.message };
    } finally {
      starting.delete(sourceId);
    }
  }

  /**
   * A copy is done: it no longer runs, its board work is cleared when it published or, a board copy,
   * replied that nothing changed (only work noted before it was forked), and it is archived: a Status or
   * Ultrastatus copy so the thread's agent can read its report when the user answers it, a board copy
   * until `sweep` deletes it.
   */
  async function finish(copyId: string, record: CopyRecord, reply: string | null): Promise<void> {
    // In the source's queue, so a look sees the copy running with the work out of date, or ended with it cleared.
    await serial(record.sourceId, async () => {
      if (record.published || (record.purpose === "board" && NOTHING_CHANGED.test((reply ?? "").trim()))) {
        const before = await workOf(record.sourceId);
        if (before.behindAt !== null && (before.behindAt < record.at || (before.behindAt === record.at && before.checkedSeq === record.seenSeq))) {
          await setWork(record.sourceId, before, { ...before, behindAt: null });
        }
      }
      if (running.delete(copyId)) signal(record.sourceId);
    });
    try {
      await bb.sdk.threads.archive({ threadId: copyId });
    } catch (cause) {
      // Its record stays, so the next start of the plugin puts it away.
      bb.log.warn(`copy: could not put ${copyId} away: ${error(cause)}`);
      return;
    }
    known.delete(copyId);
    await bb.storage.kv.delete(copyKey(copyId));
  }

  /** Every archived thread this plugin made, hidden ones too. */
  async function archivedOwnThreads() {
    const found = new Map<string, Awaited<ReturnType<typeof bb.sdk.threads.list>>[number]>();
    while (true) {
      const before = found.size;
      const page = await bb.sdk.threads.list({ archived: true, includeHidden: true, originPluginId: bb.pluginId, limit: THREAD_PAGE, offset: before });
      for (const thread of page) found.set(thread.id, thread);
      // The last page, or one with nothing new, which would be read forever.
      if (page.length < THREAD_PAGE || found.size === before) return [...found.values()];
    }
  }

  /** Archived threads of this plugin that are not board copies, so each marker is read once. */
  const notBoard = new Set<string>();

  /**
   * Deletes the board copies archived for BOARD_COPY_KEEP_MS or more, each with its Claude session. Only
   * threads this plugin marked as board copies; one that can't be read or deleted is tried again next time.
   */
  async function sweep(signal?: AbortSignal): Promise<void> {
    let threads: Awaited<ReturnType<typeof archivedOwnThreads>>;
    try {
      threads = await archivedOwnThreads();
    } catch (cause) {
      bb.log.warn(`copy: could not list the archived board copies: ${error(cause)}`);
      return;
    }
    for (const thread of threads) {
      if (signal?.aborted === true) return;
      if (thread.originPluginId !== bb.pluginId || thread.archivedAt === null || Date.now() - thread.archivedAt < BOARD_COPY_KEEP_MS) continue;
      if (notBoard.has(thread.id)) continue;
      try {
        const marker = boardMarkerSchema.safeParse(await bb.sdk.threads.getPluginMetadata({ threadId: thread.id }));
        if (!marker.success) {
          notBoard.add(thread.id);
          continue;
        }
        // Its session ids and the source's, read before the copy is deleted, so its session file goes
        // with it: when they can't be read, the copy stays for the next sweep.
        const sessionIds = thread.providerId === CLAUDE_CODE ? await sessionIdsOf(thread.id) : new Set<string>();
        const sourceIds = sessionIds.size === 0 ? new Set<string>() : await sessionIdsOf(marker.data.copyOf);
        await bb.sdk.threads.delete({ threadId: thread.id, childThreadsConfirmed: true });
        bb.log.info(`copy: deleted archived board copy ${thread.id} of ${marker.data.copyOf}`);
        await deleteSessions(thread.id, sessionIds, sourceIds);
      } catch (cause) {
        bb.log.warn(`copy: could not delete archived board copy ${thread.id}: ${error(cause)}`);
      }
    }
  }

  // At start and then every SWEEP_EVERY_MS: a service, as bb.sdk is surely bound there.
  bb.background.service(SWEEP_SERVICE, {
    start: async (stop) => {
      while (!stop.aborted) {
        await sweep(stop);
        await pause(SWEEP_EVERY_MS, stop);
      }
    },
  });

  /** A copy's turn ended with `reply`: a Status or Ultrastatus report asks in the source's "Your next move" until its own agent replies; then the copy is finished. */
  async function ended(copyId: string, record: CopyRecord, reply: string | null, endedAt = Date.now()): Promise<void> {
    const report = (reply ?? "").trim();
    if (record.purpose !== "board" && report !== "") {
      await bb.storage.kv.set(reportKey(record.sourceId), { copyId, at: endedAt, text: report.slice(0, COPY_REPORT_MAX) } satisfies CopyReport);
      signal(record.sourceId);
    }
    await finish(copyId, record, reply);
  }

  /** A copy's last reply, read from its events (for a copy that ended while the plugin was away). */
  async function lastReply(copyId: string): Promise<string | null> {
    const events = await bb.sdk.threads.events.list({ threadId: copyId, types: ["item/completed"], order: "desc", limit: "20" });
    for (const event of events) {
      const item = (event.data as { item?: { type?: unknown; text?: unknown } } | null)?.item;
      if (item?.type === "agentMessage" && typeof item.text === "string" && item.text.trim() !== "") return item.text;
    }
    return null;
  }

  /**
   * Ends a copy whose idle came without its reply (soon after its fork, or while the plugin was away),
   * from its events: its last reply, as of when its turn finished. A Status or Ultrastatus report the
   * thread's own agent answered since (a turn of its finished later) no longer asks. False when the
   * copy has not finished a turn.
   */
  async function endedByEvents(copyId: string, record: CopyRecord): Promise<boolean> {
    const [finished] = await bb.sdk.threads.events.list({ threadId: copyId, types: ["turn/completed"], order: "desc", limit: "1" });
    if (finished === undefined) return false;
    const [answered] =
      record.purpose === "board" ? [] : await bb.sdk.threads.events.list({ threadId: record.sourceId, types: ["turn/completed"], order: "desc", limit: "1" });
    const reply = answered !== undefined && answered.createdAt > finished.createdAt ? null : await lastReply(copyId);
    await ended(copyId, record, reply, finished.createdAt);
    return true;
  }

  bb.events.on("thread.idle", async ({ thread, lastAssistantText }) => {
    // Queue the note before a look can pass it. Visibility covers child
    // threads and model continuations without changing their agent sessions.
    const noted =
      thread.archivedAt !== null || thread.visibility !== "visible" || known.has(thread.id) || !canCopy(thread.id)
        ? null
        : noteTurns(thread.id).catch((cause: unknown) => {
            bb.log.warn(`copy: could not note ${thread.id}'s turn for its board: ${error(cause)}`);
            return false;
          });
    try {
      const record = await recordOf(thread.id);
      if (record !== null) {
        // A copy created with its request never idles before that request has run; an empty
        // reply (only tool calls) still ends it. A quick idle without a reply is checked again.
        if (lastAssistantText === null && Date.now() - record.at < 5_000) {
          recheck(thread.id);
          return;
        }
        await ended(thread.id, record, lastAssistantText);
        return;
      }
      // The thread's own agent replied: a copy's report no longer asks.
      if (((await bb.storage.kv.get(reportKey(thread.id))) ?? null) !== null) {
        await bb.storage.kv.delete(reportKey(thread.id));
        signal(thread.id);
      }
      if ((await noted) && lastAssistantText?.trim() && thread.queuedMessageCount === 0) {
        // Wait outside serial: restoring a finished copy may need the same queue.
        await ready;
        await startFirstBoard(thread.id, "idle");
      }
    } catch (cause) {
      bb.log.warn(`copy: could not note ${thread.id}'s turn for its board: ${error(cause)}`);
    }
  });

  // A copy whose turn failed stops counting as running, so its loader ends and the next look can
  // start another; the work it was to bring in stays. Its record stays too: bb may retry the turn
  // (provider-retry), and the retried turn still publishes to the thread it copies and is put away when it ends.
  bb.events.on("thread.failed", ({ thread }) => {
    if (running.delete(thread.id)) signal(known.get(thread.id)?.sourceId ?? thread.id);
  });

  /** Ends a copy that went idle without a reply soon after its fork, once it is still idle 5 seconds on and has finished a turn (not one still waiting to run). */
  function recheck(copyId: string): void {
    const timer = setTimeout(() => {
      rechecks.delete(timer);
      void (async () => {
        try {
          const record = await recordOf(copyId);
          if (record === null) return;
          const thread = await bb.sdk.threads.get({ threadId: copyId });
          if (thread.status !== "idle") return;
          // Its reply as its events hold it: the idle came before the reply was known.
          await endedByEvents(copyId, record);
        } catch (cause) {
          bb.log.warn(`copy: could not check ${copyId} again: ${error(cause)}`);
        }
      })();
    }, 5_000);
    rechecks.add(timer);
  }

  bb.onDispose(() => {
    for (const timer of rechecks) clearTimeout(timer);
    rechecks.clear();
  });

  /** Whether a background copy keeps this thread's board, as far as known now: false for a while after bb refused to fork it. */
  function canCopy(sourceId: string): boolean {
    const at = refused.get(sourceId);
    return at === undefined || Date.now() - at > NO_COPY_MS;
  }

  // Survive a reload: refusals (so a thread that can't be forked keeps its own board instructions) and
  // the copies still running (so a look doesn't fork a second one). The board updates the old design
  // planned after each turn (`boardDue:`) become out-of-date marks, brought up to date on the next look.
  const ready = (async () => {
    try {
      for (const key of await bb.storage.kv.list("noCopy:")) {
        const parsed = z.object({ at: z.number() }).safeParse(await bb.storage.kv.get(key));
        if (parsed.success) refused.set(key.slice("noCopy:".length), parsed.data.at);
      }
      // Each copy is checked with bb, whatever its age: one that works now runs (until it is stale);
      // one that ended while the plugin was away is put away now, with its last reply; one that failed
      // waits for bb's retry until it is stale, then is put away; one bb no longer has is forgotten.
      for (const key of await bb.storage.kv.list("copy:")) {
        const parsed = recordSchema.safeParse(await bb.storage.kv.get(key));
        const copyId = key.slice("copy:".length);
        if (!parsed.success) continue;
        const record = parsed.data;
        const stale = Date.now() - record.at >= COPY_STALE_MS;
        known.set(copyId, record);
        try {
          const thread = await bb.sdk.threads.get({ threadId: copyId });
          if (thread.status === "idle") {
            if (await endedByEvents(copyId, record)) continue;
            if (stale) await finish(copyId, record, null);
            // Its request has yet to run: it counts as running, so a look doesn't fork a second one.
            else running.set(copyId, record);
          } else if (thread.status === "error") {
            if (stale) await finish(copyId, record, null);
          } else if (!stale) running.set(copyId, record);
        } catch (cause) {
          if (stale && /not found|404/i.test(error(cause))) {
            known.delete(copyId);
            await bb.storage.kv.delete(key);
          }
        }
      }
      for (const key of await bb.storage.kv.list("boardDue:")) {
        const sourceId = key.slice("boardDue:".length);
        if (THREAD_ID.test(sourceId)) {
          await serial(sourceId, async () => {
            const before = await workOf(sourceId);
            if (before.behindAt === null) await setWork(sourceId, before, { ...before, behindAt: Date.now() });
          });
        }
        await bb.storage.kv.delete(key);
      }
    } catch (cause) {
      bb.log.warn(`copy: could not read the copies, refusals or planned updates from before the start: ${error(cause)}`);
    }
  })();

  return {
    run: (sourceId: string, text: string, purpose: CopyPurpose) => run(sourceId, text, purpose, "button"),
    /** A thread's first board, or its new one after a clear: one board copy, unless one already runs (then null). */
    startFirstBoard,
    look,
    canCopy,
    /** Resolves once the copies, refusals and marks from before the start are read. */
    ready,
    /** The copy working for this thread now (what it does and since when), for the board's loader; null when none runs. */
    activeFor(sourceId: string): { purpose: CopyPurpose; since: number; expiresInMs: number } | null {
      const copy = activeCopy(sourceId);
      return copy === null ? null : { purpose: copy.purpose, since: copy.at, expiresInMs: copy.at + COPY_STALE_MS - Date.now() };
    },
    /**
     * Whether a board copy may still publish to its source's board: only while the board's newest
     * version is the one it stored last, or, before it stored one, while the newest version and the
     * thread's latest clear are older than its fork. An Ultrastatus or Status the user asked for always may.
     */
    async mayPublish(copyId: string, newest: { id: string; at: number } | null, clearedAt: number | null): Promise<boolean> {
      const record = await recordOf(copyId);
      if (record === null || record.purpose !== "board") return true;
      if (record.publishedVersion !== null) return newest?.id === record.publishedVersion && (clearedAt ?? -1) < newest.at;
      return (newest?.at ?? -1) < record.at && (clearedAt ?? -1) < record.at;
    },
    /** Whether the thread did work since its board was last brought up to date, and a copy would bring it in. */
    async behind(sourceId: string): Promise<boolean> {
      return canCopy(sourceId) && (await workOf(sourceId)).behindAt !== null;
    },
    /** A copy published to its source's board: when it ends, the work it saw is on the board. Kept in kv, so a reload keeps it. */
    async notePublished(copyId: string, versionId: string): Promise<void> {
      const record = await recordOf(copyId);
      if (record === null) return;
      const marked = { ...record, published: true, publishedVersion: versionId };
      known.set(copyId, marked);
      if (running.has(copyId)) running.set(copyId, marked);
      await bb.storage.kv.set(copyKey(copyId), marked);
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
      if (THREAD_ID.test(sourceId) && !known.has(copyId)) known.set(copyId, { sourceId, purpose, at: Date.now(), published: false, publishedVersion: null });
    },
  };
}
