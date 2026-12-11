// One fenced block in an assistant reply: ```ui renders the spec language
// through LiveUi, ```app renders a sandboxed HTML app. The BB fence slot
// (SlotFence) and the Status board mount this, so they behave the same.
import { memo, useCallback, useContext, useLayoutEffect, useMemo, useRef } from "react";
import { useBbNavigate, useComposers, useSdk, type ExperimentalLiveFileTarget } from "@get-bb/plugin-sdk/app";
import { compileStreaming } from "../core";
import { uiFencePlace } from "../core/fences";
import { asksQuestion } from "../core/questions";
import { fileOpenTarget, THREAD_STORAGE_PREFIX } from "../core/file-target";
import { useAnswerComposers } from "./answerSheet";
import { AppBlock } from "./AppBlock";
import { holdGroup } from "./ballot";
import { LiveUi, RenderFailure, type AnswerTarget } from "./LiveUi";
import { useReplyText } from "./replyText";
import { InNextMoveContext } from "./runtime";
import { useAssetLoader, useAudioLoader, useImageLoader, useLoadedData, useTextLoader } from "./useLoadedData";
import { useReplyIndex, useReplyWriting, useSuperseded } from "./useSuperseded";
import { useMotionScope } from "./components/motion";

export type FenceLanguage = "ui" | "app";

export interface ThreadActions {
  /** Posts `text` to the thread as the user's message: only for a thread without a composer on screen to stage answers in. */
  send(threadId: string, text: string): Promise<void>;
  openFile(threadId: string, path: string, line?: number): Promise<boolean>;
}

/**
 * Send and file-open for any thread on screen, and the thread composers
 * handed to their answer sheets (ui/answerSheet.ts). Stable across renders,
 * though the composer list changes on every keystroke.
 */
export function useThreadActions(): ThreadActions {
  useAnswerComposers(useComposers());
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const send = useCallback(
    async (threadId: string, text: string) => {
      await sdk.threads.send({ threadId, mode: "queue-if-active", input: [{ type: "text", text, mentions: [] }] });
    },
    [sdk],
  );
  const openFile = useCallback(
    async (threadId: string, path: string, line?: number) => {
      const location = line === undefined ? null : ({ kind: "line", line, column: null } as const);
      const open = (target: ExperimentalLiveFileTarget) => navigate.experimental_openFilePreview({ target, location });
      // An absolute path is placed by the thread's roots (core/file-target.ts),
      // the same ones data-source.ts reads Image(path) and Load(path) from; a
      // `$BB_THREAD_STORAGE/` path needs neither the thread nor its roots.
      const absolute = path.startsWith("/");
      const [thread, storage] = await Promise.all([
        path.startsWith(THREAD_STORAGE_PREFIX) ? null : sdk.threads.get({ threadId, include: "environment" }),
        absolute ? sdk.threads.storageLocation({ threadId }).catch(() => null) : null,
      ]);
      const environment = thread !== null && "environment" in thread ? (thread.environment ?? null) : null;
      const workspace = typeof environment?.path === "string" ? environment.path : null;
      const target = fileOpenTarget(path, { storage: storage?.storageRootPath ?? null, workspace });
      if (target === null) return false;
      if (target.kind === "thread-storage") return open({ kind: "thread-storage", threadId, path: target.path });
      if (target.kind === "workspace") {
        return thread?.environmentId == null ? false : open({ kind: "workspace", environmentId: thread.environmentId, path: target.path });
      }
      const hostId = typeof environment?.hostId === "string" ? environment.hostId : storage?.hostId;
      return hostId === undefined ? false : open({ kind: "host", hostId, path: target.path });
    },
    [sdk, navigate],
  );
  return useMemo(() => ({ send, openFile }), [send, openFile]);
}

export const Fence = memo(function Fence({
  language,
  code,
  complete,
  stateKey,
  threadId,
  messageId,
  fence,
  rendered = false,
  place,
  actions,
  origin,
}: {
  language: FenceLanguage;
  code: string;
  /** UI input stopped (closed or unclosed); apps arrive here only closed or streaming. */
  complete: boolean;
  stateKey: string;
  threadId: string;
  /** The assistant message holding the block: BB's message id, which is also its timeline row id. */
  messageId: string;
  /** The block's index among the message's blocks of its language. */
  fence: number;
  /**
   * `fence` is BB's renderer index (SlotFence), which counts fences
   * `findFences` does not: a ```ui block's Send then reads the reply's text
   * to name it by its `findFences` place (core/fences.ts `uiFencePlace`).
   * Without it, `fence` already is that place (a board, Your next move).
   */
  rendered?: boolean;
  /** The block's `findFences` place when `fence` is not it and the caller knows it (Your next move numbers by BB's renderer too). */
  place?: number;
  actions: ThreadActions;
  /** For a block outside the chat (a status board): the line written above its answers, saying where they come from. */
  origin?: string;
}) {
  return language === "app" ? (
    <AppFence code={code} complete={complete} stateKey={stateKey} threadId={threadId} messageId={messageId} fence={fence} actions={actions} origin={origin} />
  ) : (
    // Keyed by block: a row BB hands another reply's block starts over, never showing the files or program of the one before.
    <UiFence
      key={stateKey}
      code={code}
      complete={complete}
      stateKey={stateKey}
      threadId={threadId}
      messageId={messageId}
      fence={fence}
      rendered={rendered}
      place={place}
      actions={actions}
      origin={origin}
    />
  );
});

/** Where a block's answers go in its thread (see AnswerTarget), for ```ui blocks and apps alike. */
function useAnswerTarget(
  threadId: string,
  messageId: string,
  fence: number,
  actions: ThreadActions,
  origin: string | undefined,
  place?: number | null,
): AnswerTarget {
  const reply = useReplyIndex(threadId, messageId);
  return useMemo<AnswerTarget>(
    () => ({ kind: "thread", threadId, messageId, fence, place, reply, origin, send: (text) => actions.send(threadId, text) }),
    [threadId, messageId, fence, place, reply, origin, actions],
  );
}

/**
 * A rendered asking block's place among its reply's ```ui fences as
 * `findFences` counts them, read from the finished reply's text: undefined
 * when not needed (`fence` is that place) or not read yet, null when the
 * reply or the block is not found there, or the read gave up. While the
 * text is on its way the reply's Send waits (ui/ballot.ts `holdGroup`); once
 * the read gives up the Send goes ahead and names the block `#?`, and a later
 * read that comes through names it after all.
 */
function useFencePlace(threadId: string, messageId: string, fence: number, code: string, wanted: boolean): number | null | undefined {
  const reply = useReplyText(threadId, messageId, wanted, code);
  const waiting = reply.status === "reading";
  useLayoutEffect(() => (waiting ? holdGroup(`${threadId}\n${messageId}`, false) : undefined), [waiting, threadId, messageId]);
  return useMemo(() => {
    if (reply.status === "failing") return null;
    if (reply.status !== "ready") return undefined;
    return reply.text === null ? null : uiFencePlace(reply.text, fence, code);
  }, [reply, fence, code]);
}

function AppFence({
  code,
  complete,
  stateKey,
  threadId,
  messageId,
  fence,
  actions,
  origin,
}: {
  code: string;
  complete: boolean;
  stateKey: string;
  threadId: string;
  messageId: string;
  fence: number;
  actions: ThreadActions;
  origin: string | undefined;
}) {
  const answers = useAnswerTarget(threadId, messageId, fence, actions, origin);
  const superseded = useSuperseded(threadId, messageId);
  // Null while BB's outline is read: an app's answers stay open until it says.
  return <AppBlock html={code} ready={complete} stateKey={stateKey} answers={answers} superseded={superseded === true} />;
}

function UiFence({
  code,
  complete,
  stateKey,
  threadId,
  messageId,
  fence,
  rendered,
  place: known,
  actions,
  origin,
}: {
  code: string;
  complete: boolean;
  stateKey: string;
  threadId: string;
  messageId: string;
  fence: number;
  rendered: boolean;
  place: number | undefined;
  actions: ThreadActions;
  origin: string | undefined;
}) {
  const result = useMemo(() => compileStreaming(code), [code]);
  // While the reply streams, an unparseable prefix keeps the last good render.
  const lastGood = useRef(result.program === null ? null : result);
  if (result.program !== null) lastGood.current = result;
  const shown = lastGood.current;
  const data = useLoadedData({ threadId }, shown?.program ?? null, stateKey);
  const loadImage = useImageLoader({ threadId }, stateKey);
  const readText = useTextLoader({ threadId }, stateKey);
  const loadAudio = useAudioLoader({ threadId });
  const loadAsset = useAssetLoader({ threadId });
  const superseded = useSuperseded(threadId, messageId);
  const writing = useReplyWriting(threadId, messageId);
  // A finished reply's asking block reads the reply's text for the place its Send names; one the thread moved past sends nothing.
  const asking = useMemo(() => shown?.program != null && asksQuestion(shown.program), [shown]);
  const read = useFencePlace(threadId, messageId, fence, code, known === undefined && rendered && complete && !writing && asking && superseded !== true);
  const place = known ?? read;
  const answers = useAnswerTarget(threadId, messageId, fence, actions, origin, place);
  const openFile = useCallback((path: string, line?: number) => actions.openFile(threadId, path, line), [actions, threadId]);
  // Your next move shows finished replies only, and a board's blocks (they have an origin) are no reply.
  const inNextMove = useContext(InNextMoveContext);
  const motion = useMotionScope();

  if (shown?.program == null) {
    return complete ? (
      <RenderFailure source={code} diagnostics={result.diagnostics} />
    ) : (
      <div
        {...motion}
        role="status"
        aria-label="Building UI"
        className="not-prose my-3 h-20 animate-pulse rounded-xl border border-border bg-surface-recessed"
      />
    );
  }
  return (
    <LiveUi
      program={shown.program}
      compileDiagnostics={complete && !result.complete ? result.diagnostics : shown.diagnostics}
      source={code}
      stateKey={stateKey}
      data={data}
      answers={answers}
      openFile={openFile}
      loadImage={loadImage}
      readText={readText}
      loadAudio={loadAudio}
      loadAsset={loadAsset}
      superseded={superseded}
      threadId={threadId}
      blockKey={stateKey}
      streaming={!complete}
      writing={writing && origin === undefined && !inNextMove}
    />
  );
}
