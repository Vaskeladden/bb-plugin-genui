// The state of the questionnaires on screen (core/ballot.ts has the rules):
// each block's picks and what it sent, kept per block in localStorage so a
// reload or a scroll away loses nothing, and the blocks of one reply, which
// one Send answers together. Blocks are separate React roots, so this is a
// module-level store they subscribe to. Nothing here touches the composer.
import { createContext, useCallback, useContext, useSyncExternalStore } from "react";
import { NO_PICKS, type Ballot, type Picks } from "../core/ballot";
import type { BallotText } from "../core/ballotText";
import type { Value } from "../core/types";

/** The block a component asks in; null in a block that asks nothing. */
export interface BallotApi {
  readonly picks: Picks;
  update(change: (picks: Picks) => Picks): void;
  /** Sent, or the thread moved on: nothing changes any more. */
  readonly locked: boolean;
  readonly words: BallotText;
  /** The state the block was written with: what the agent recommends. */
  readonly initial: Readonly<Record<string, Value>>;
}

export const BallotContext = createContext<BallotApi | null>(null);
export const useBallot = (): BallotApi | null => useContext(BallotContext);

/** True inside a Form: its fields are the questionnaire's questions. */
export const InFormContext = createContext(false);

/** True where the Send sits outside the blocks (Your next move), so a block draws none. */
export const SendOutsideContext = createContext(false);

const listeners = new Set<() => void>();
function changed(): void {
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// ---------------------------------------------------------------------------
// Picks and sent records, per block

/** What a block that is not stored (the gallery) picked and sent. */
const memory = new Map<string, string>();
/** Keys storage refused (full, or blocked): the page's copy is the true one. */
const unsaved = new Set<string>();
/** Parsed once per stored text, so a snapshot keeps its identity until it changes. */
const parsed = new Map<string, { readonly raw: string; readonly value: unknown }>();

function readRaw(key: string, persist: boolean): string | null {
  if (!persist || unsaved.has(key)) return memory.get(key) ?? null;
  try {
    return localStorage.getItem(key);
  } catch {
    return memory.get(key) ?? null;
  }
}

function write(key: string, persist: boolean, value: unknown): void {
  const raw = JSON.stringify(value);
  memory.set(key, raw);
  if (persist) {
    try {
      localStorage.setItem(key, raw);
      unsaved.delete(key);
    } catch {
      // Storage full or blocked: it still holds for this page.
      unsaved.add(key);
    }
  }
  changed();
}

function read<T>(key: string, persist: boolean, accept: (value: unknown) => T): T {
  const raw = readRaw(key, persist);
  const known = parsed.get(key);
  if (known !== undefined && known.raw === (raw ?? "")) return known.value as T;
  let stored: unknown = null;
  try {
    stored = raw === null ? null : JSON.parse(raw);
  } catch {
    stored = null;
  }
  const value = accept(stored);
  parsed.set(key, { raw: raw ?? "", value });
  return value;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function acceptPicks(stored: unknown): Picks {
  if (!isRecord(stored)) return NO_PICKS;
  const part = <K extends keyof Picks>(name: K): Picks[K] => (isRecord(stored[name]) ? stored[name] : {}) as Picks[K];
  return { choices: part("choices"), other: part("other"), steps: part("steps"), done: part("done"), weights: part("weights") };
}

const acceptSent = (stored: unknown): string | null => (isRecord(stored) && typeof stored.text === "string" ? stored.text : null);

const picksKey = (block: string): string => `${block}:picks`;
const sentKey = (block: string): string => `${block}:sent`;

/** A block's picks, how to change them, and the message it sent (null until it did). */
export function useBlockBallot(block: string, persist: boolean): { picks: Picks; update: BallotApi["update"]; sent: string | null } {
  const picks = useSyncExternalStore(subscribe, () => read(picksKey(block), persist, acceptPicks));
  const sent = useSyncExternalStore(subscribe, () => read(sentKey(block), persist, acceptSent));
  const update = useCallback(
    (change: (picks: Picks) => Picks) => write(picksKey(block), persist, change(read(picksKey(block), persist, acceptPicks))),
    [block, persist],
  );
  return { picks, update, sent };
}

export function markSent(block: string, persist: boolean, text: string): void {
  write(sentKey(block), persist, { text });
}

// ---------------------------------------------------------------------------
// State the user changed, per block

const acceptState = (stored: unknown): Readonly<Record<string, Value>> =>
  // fromEntries defines own properties, so a `__proto__` state name stays data.
  isRecord(stored) ? Object.fromEntries(Object.entries(stored as Record<string, Value>)) : {};

/**
 * The `$state` values the user changed in a block, and how to change one. Both
 * views of a block (the reply's and Your next move's) read the same ones.
 */
export function useBlockState(block: string): { changed: Readonly<Record<string, Value>>; change(name: string, value: Value): void } {
  const changed = useSyncExternalStore(subscribe, () => read(block, true, acceptState));
  const change = useCallback((name: string, value: Value) => write(block, true, { ...read(block, true, acceptState), [name]: value }), [block]);
  return { changed, change };
}

// ---------------------------------------------------------------------------
// The blocks one Send answers

/** One asking block on screen, as the Send needs it. */
export interface BallotBlock {
  readonly block: string;
  readonly fence: number;
  /** Which block its answers answer, as the Send names it (core/ballot.ts `ballotSource`). */
  readonly source: string;
  readonly ballot: Ballot;
  readonly words: BallotText;
  /** Still being written. */
  readonly streaming: boolean;
  /** The thread moved on without an answer. */
  readonly superseded: boolean;
  /** What it sent, if it did. */
  readonly sent: string | null;
  readonly persist: boolean;
  /** The line above its answers, for a block outside the chat. */
  readonly origin: string | null;
  /** Posts the message; null in the gallery, which posts nothing. */
  readonly send: ((text: string) => Promise<void>) | null;
}

/** Group (a reply) → its mounted blocks, by block. */
const groups = new Map<string, Map<symbol, BallotBlock>>();
const NONE: readonly BallotBlock[] = [];
const listed = new Map<string, readonly BallotBlock[]>();

function list(group: string): void {
  const blocks = new Map<string, BallotBlock>();
  // The same block mounted twice (two message fields on screen) counts once.
  for (const entry of groups.get(group)?.values() ?? []) blocks.set(entry.block, entry);
  if (blocks.size === 0) listed.delete(group);
  else listed.set(group, [...blocks.values()].sort((a, b) => a.fence - b.fence));
  changed();
}

/** Puts a mounted block in its group; returns what takes it out again. */
export function register(group: string, mount: symbol, block: BallotBlock): () => void {
  let members = groups.get(group);
  if (members === undefined) groups.set(group, (members = new Map()));
  members.set(mount, block);
  list(group);
  return () => {
    const current = groups.get(group);
    current?.delete(mount);
    if (current?.size === 0) groups.delete(group);
    list(group);
  };
}

/** The asking blocks of a group, in reply order. */
export function useBallotGroup(group: string): readonly BallotBlock[] {
  return useSyncExternalStore(subscribe, () => listed.get(group) ?? NONE);
}

// ---------------------------------------------------------------------------
// The one message a group is posting

const posting = new Set<string>();

/** Claims the group's Send: false while another of its Sends is already posting. */
export function startSend(group: string): boolean {
  if (posting.has(group)) return false;
  posting.add(group);
  changed();
  return true;
}

export function endSend(group: string): void {
  posting.delete(group);
  changed();
}

export function useSending(group: string): boolean {
  return useSyncExternalStore(subscribe, () => posting.has(group));
}

// ---------------------------------------------------------------------------
// Replies with a block not on screen yet

/** Group → its blocks not fetched yet (a stored `::ui`), each with whether fetching it keeps failing. */
const held = new Map<string, Map<symbol, boolean>>();

/** Holds the group's Send until the returned release: it may still gain a question. */
export function holdGroup(group: string, failing: boolean): () => void {
  const hold = Symbol();
  let holds = held.get(group);
  if (holds === undefined) held.set(group, (holds = new Map()));
  holds.set(hold, failing);
  changed();
  return () => {
    const current = held.get(group);
    current?.delete(hold);
    if (current?.size === 0) held.delete(group);
    changed();
  };
}

/** What holds the group's Send: a block on its way, one that keeps failing, or nothing. */
export function useHeld(group: string): "loading" | "failing" | null {
  return useSyncExternalStore(subscribe, () => {
    const holds = held.get(group);
    if (holds === undefined) return null;
    return [...holds.values()].includes(true) ? "failing" : "loading";
  });
}

// ---------------------------------------------------------------------------
// Whether a thread's agent runs

/** Who reports → the threads it says run. */
const reports = new Map<symbol, ReadonlySet<string>>();

/**
 * Takes down what the composers `reporter` sees on screen say. Kept here so a
 * block only renders again when it changes, not on every keystroke in a
 * composer.
 */
export function reportRunning(reporter: symbol, composers: readonly { readonly scope: { readonly kind: string; readonly threadId?: string }; readonly isRunning?: boolean }[]): void {
  const now = new Set(composers.flatMap(({ scope, isRunning }) => (scope.kind === "thread" && scope.threadId !== undefined && isRunning === true ? [scope.threadId] : [])));
  const before = reports.get(reporter);
  if ((before?.size ?? 0) === now.size && [...now].every((thread) => before?.has(thread))) return;
  if (now.size === 0) reports.delete(reporter);
  else reports.set(reporter, now);
  changed();
}

/** `reporter` is gone: what it said goes with it. */
export function forgetRunning(reporter: symbol): void {
  if (reports.delete(reporter)) changed();
}

/** Whether a composer on screen says the thread's agent runs; without one, it does not. */
export function useThreadRunning(threadId: string): boolean {
  return useSyncExternalStore(subscribe, () => [...reports.values()].some((threads) => threads.has(threadId)));
}
