// Which ```ui blocks "Your next move" (ui/OpenQuestions.tsx) shows above the
// message field right now. The reply's own copy of such a block folds to one
// line pointing there, so a question is answered in one place. Blocks are
// separate React roots, so this is a module-level store they subscribe to.
import { useLayoutEffect, useSyncExternalStore } from "react";

/** Block key → how many boxes show it: a thread can have more than one message field on screen. */
const shown = new Map<string, number>();
const listeners = new Set<() => void>();

/** A block's key: its reply and its index among the reply's ```ui blocks, or its stored UI's id. */
export const nextMoveKey = (messageId: string, block: number | string): string => `${messageId}#${block}`;

function changed(): void {
  for (const listener of listeners) listener();
}

/** Puts `keys` in the box in place of what it showed; returns what takes them out again. */
export function showInNextMove(keys: readonly string[]): () => void {
  for (const key of keys) shown.set(key, (shown.get(key) ?? 0) + 1);
  changed();
  return () => {
    for (const key of keys) {
      const count = (shown.get(key) ?? 1) - 1;
      if (count > 0) shown.set(key, count);
      else shown.delete(key);
    }
    changed();
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** True while the box shows block `block` of reply `messageId`. */
export function useInNextMove(messageId: string, block: number | string): boolean {
  const key = nextMoveKey(messageId, block);
  return useSyncExternalStore(subscribe, () => shown.has(key));
}

// Finished questions in the timeline and the composer (even folded).
// A later progress update asks nothing and cannot replace a question.
const questions = new Map<symbol, { thread: string; index: number }>();

export function useReplacedQuestion(thread: string, index: number | null, ready: boolean): boolean {
  useLayoutEffect(() => {
    if (index === null || !ready) return;
    const key = Symbol();
    questions.set(key, { thread, index });
    changed();
    return () => {
      questions.delete(key);
      changed();
    };
  }, [thread, index, ready]);
  return useSyncExternalStore(subscribe, () =>
    index !== null && [...questions.values()].some((other) => other.thread === thread && other.index > index),
  );
}
