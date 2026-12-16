// A finished reply's text, read from BB's timeline: Your next move finds its
// questions in it, and a reply's questionnaire finds where its block stands
// among the text's ```ui fences (core/fences.ts `uiFencePlace`), the number
// its Send names it by.
import { useEffect, useState } from "react";
import { useSdk, type PluginBrowserBbSdk as Sdk } from "@get-bb/plugin-sdk/app";
import { rendersUi } from "../core/fences";

/** The most turns one timeline page is asked for. */
export const MAX_TURNS = 24;
/**
 * Pages read for one set of replies: BB's newest page holds the running turn
 * only, whatever is asked for, and the pages before it the turns asked for.
 * A reply older than these stays in the chat only.
 */
const MAX_PAGES = 4;
const RETRY_DELAY_MS = 4_000;
const SLOW_RETRY_MS = 30_000;
const MAX_ATTEMPTS = 3;
/** A read that has not answered by then failed: the Send says a part is missing instead of waiting for good. */
export const READ_TIMEOUT_MS = 10_000;
/** Finished replies' texts do not change: each is read once per page. */
const MAX_KEPT = 200;

/** A page of BB's timeline, read without a change tag. */
type Timeline = Awaited<ReturnType<Sdk["threads"]["timeline"]>>;

/** The text of the replies in `wanted` (taken out of it as they are found), from the thread's newest timeline pages. */
export async function replyTexts(sdk: Sdk, threadId: string, wanted: Set<string>, turns: number, signal: AbortSignal): Promise<Map<string, string>> {
  const texts = new Map<string, string>();
  let before: { beforeAnchorId: string; beforeAnchorSeq: string } | undefined;
  for (let page = 0; page < MAX_PAGES && wanted.size > 0; page++) {
    const read: Timeline = await sdk.threads.timeline({ threadId, segmentLimit: String(turns), deferContent: "true", signal, ...before });
    for (const row of read.rows) {
      if (row.kind === "conversation" && row.role === "assistant" && wanted.delete(row.id)) texts.set(row.id, row.text);
    }
    const older = read.timelinePage?.olderCursor;
    if (older == null) break;
    before = { beforeAnchorId: older.anchorId, beforeAnchorSeq: String(older.anchorSeq) };
  }
  return texts;
}

/** Message id → its text, or null: not on the pages read. */
const kept = new Map<string, string | null>();
/** Reads under way, so the blocks of one reply read its text once. */
const reading = new Map<string, Promise<string | undefined>>();

function readReply(sdk: Sdk, threadId: string, messageId: string): Promise<string | undefined> {
  let read = reading.get(messageId);
  if (read === undefined) {
    // Not aborted with one block: another may wait on the same read. Only the timeout aborts it.
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new Error(`The reply's text did not come within ${READ_TIMEOUT_MS / 1000} s`));
      }, READ_TIMEOUT_MS);
    });
    read = Promise.race([replyTexts(sdk, threadId, new Set([messageId]), MAX_TURNS, abort.signal), timeout])
      .then((texts) => texts.get(messageId))
      .finally(() => {
        clearTimeout(timer);
        reading.delete(messageId);
      });
    reading.set(messageId, read);
  }
  return read;
}

function keep(messageId: string, text: string | null): void {
  kept.set(messageId, text);
  while (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!);
}

export type ReplyText =
  | { readonly status: "off" | "reading" | "failing" }
  /** `text` null: the reply is not on the pages read. */
  | { readonly status: "ready"; readonly text: string | null };

/**
 * The text of reply `messageId` with the ```ui block `body` in it, read once
 * `wanted` (its message finished). A read that fails, misses the reply or has
 * not the block yet (a reply read before its text was whole) is tried again;
 * after a few tries a reply still without the block is "ready" with what was
 * read, and a read that keeps failing or does not answer within
 * `READ_TIMEOUT_MS` is "failing" and keeps being tried, slower.
 */
export function useReplyText(threadId: string, messageId: string, wanted: boolean, body: string): ReplyText {
  const sdk = useSdk();
  const [, setRead] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const cached = kept.get(messageId);
  // The same match uiFencePlace makes (core/fences.ts): a text that renders the block is read whole.
  const whole = cached === undefined ? false : cached !== null && rendersUi(cached, body);
  const settled = whole || (cached !== undefined && attempt >= MAX_ATTEMPTS);
  useEffect(() => {
    if (!wanted || settled) return;
    let live = true;
    let retry: number | undefined;
    const again = () => {
      retry = window.setTimeout(() => setAttempt((count) => count + 1), attempt + 1 < MAX_ATTEMPTS ? RETRY_DELAY_MS : SLOW_RETRY_MS);
    };
    readReply(sdk, threadId, messageId).then(
      (text) => {
        if (!live) return;
        const found = text !== undefined && rendersUi(text, body);
        if (!found && attempt + 1 < MAX_ATTEMPTS) return again();
        keep(messageId, text ?? null);
        setAttempt((count) => Math.max(count, found ? count : MAX_ATTEMPTS));
        setRead((count) => count + 1);
      },
      () => {
        if (!live) return;
        // The last quick try failed too: the Send says a part is missing, and the reads go on, slower.
        if (attempt + 1 >= MAX_ATTEMPTS) setFailed(true);
        again();
      },
    );
    return () => {
      live = false;
      window.clearTimeout(retry);
    };
  }, [sdk, threadId, messageId, wanted, settled, attempt, body]);
  if (!wanted) return { status: "off" };
  if (settled) return { status: "ready", text: cached ?? null };
  return { status: failed ? "failing" : "reading" };
}
