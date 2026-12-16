// Renders a compiled spec and re-evaluates it locally on every state change
// (no model round trip). Shared by fenced ```ui blocks and stored ::ui UIs;
// each caller supplies where answers go and how file links reach its thread.
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { collectLoads, dataKey, evaluate, imageSearches, initialState, toMarkdownWithImages, wikiPhotos, type LoadedData, type Program } from "../core";
import { answersText } from "../core/answers";
import { ballotLang, ballotSource, collectBallot } from "../core/ballot";
import { quoteSourceLines } from "../core/sourceLine";
import { useReplacedQuestion } from "./nextMove";
import { ballotText } from "../core/ballotText";
import { asksQuestion } from "../core/questions";
import type { Action, Diagnostic, Value } from "../core/types";
import { GALLERY_SHEET, sheetFor, useBlockAnswers, type Selection, type SentAnswer, type SheetEntry } from "./answerSheet";
import { BallotContext, register, SendOutsideContext, useBlockBallot, useBlockState, useBallotGroup, useHeld, useSending, type BallotApi } from "./ballot";
import {
  DiagnosticList,
  exampleTitle,
  GalleryFooter,
  ReplySource,
  type GalleryExample,
  type SourceFile,
  type SourceLanguage,
} from "./FrameFooter";
import { RenderNodes } from "./render";
import { useReservedHeight } from "./reservedHeight";
import { AnswersContext, InNextMoveContext, SuggestionAnswersContext, UiRuntimeContext, type Answers, type UiRuntime } from "./runtime";
import { BallotSend } from "./components/questionnaire";
import { openableLink } from "./components/action-logic";
import { HintProvider } from "./components/inputs";
import { EntranceContext, newStreamCadence, trackStream, useMotionScope } from "./components/motion";
import { foundImages, foundWikiPhotos } from "./webLookups";

/** Blocks mounted in this page, so a remount (BB's timeline while scrolling) doesn't replay entrances. */
const MOUNTED = new Set<string>();
/** Long enough to cover the remount's first commit, short enough for the user's next action to animate. */
const REMOUNT_QUIET_MS = 300;
/** Where a question that is not on screen sorts within its block. */
const UNPLACED = Number.MAX_SAFE_INTEGER;

/**
 * Where a block's answers go. In a thread they are staged into the thread's
 * composer (ui/answerSheet.ts). A ballot posts directly, as does a suggestion
 * when no composer is on screen. The gallery shows what it would stage.
 */
export type AnswerTarget =
  | {
      readonly kind: "thread";
      readonly threadId: string;
      /** The assistant message holding the block. */
      readonly messageId: string;
      /** The block's index among the message's ```ui blocks (BB's renderer index for a block in the chat). */
      readonly fence: number;
      /**
       * The block's place among the message text's ```ui fences as
       * `findFences` counts them, which its Send names it by: absent when
       * `fence` is that place, null when the text does not have the block.
       */
      readonly place?: number | null;
      /** The message's index in the thread, once known (reply order of the answers). */
      readonly reply: number | null;
      /** For a block outside the chat (a status board): the line that says where its answers come from (core/answers.ts). */
      readonly origin?: string;
      send(text: string, form?: string): Promise<void>;
    }
  | { readonly kind: "gallery" };

export function LiveUi({
  program,
  compileDiagnostics,
  source,
  stateKey,
  data,
  answers: target,
  openFile,
  loadImage,
  readText,
  loadAudio,
  loadAsset,
  superseded: answeredBefore = false,
  threadId,
  blockKey,
  gallery,
  streaming = false,
  writing = false,
}: {
  program: Program;
  compileDiagnostics: readonly Diagnostic[];
  source: string;
  stateKey: string;
  /** Files the spec reads with Load and Snippet, keyed by `dataKey`. */
  data?: ReadonlyMap<string, LoadedData>;
  answers: AnswerTarget;
  openFile: UiRuntime["openFile"];
  loadImage: UiRuntime["loadImage"];
  readText: UiRuntime["readText"];
  loadAudio: UiRuntime["loadAudio"];
  loadAsset: UiRuntime["loadAsset"];
  /**
   * A later user message exists in the thread (see UiRuntime.superseded);
   * null while that isn't known yet, when the block remembers no height.
   */
  superseded?: boolean | null;
  threadId: UiRuntime["threadId"];
  blockKey: UiRuntime["blockKey"];
  /** Set on the gallery page: which example this is (see Frame). */
  gallery?: GalleryExample;
  /** The reply is still writing this block: what mounts fades at the stream's pace (motion.ts). */
  streaming?: boolean;
  /** The reply holding this block may still be growing (a later block of it too): its Send waits. */
  writing?: boolean;
}) {
  // State is the program's initial values overlaid with what the user changed.
  // Keeping the two apart lets a still-streaming program add state variables
  // without resetting the ones the user already moved.
  const initial = useMemo(() => initialState(program, data), [program, data]);
  // Read from the shared store: the reply's view and the box's change the same values.
  const { changed, change } = useBlockState(stateKey);
  const state = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(initial).map(([name, value]) => [
          name,
          Object.hasOwn(changed, name) ? changed[name] : value,
        ]),
      ),
    [initial, changed],
  );
  const navigate = useBbNavigate();
  const setValue = useCallback(
    (name: string, value: Value) => {
      if (Object.hasOwn(initial, name)) change(name, value);
    },
    [initial, change],
  );

  const runAction = useCallback(
    async (action: Action) => {
      switch (action.type) {
        case "set":
          setValue(action.name, action.value);
          return;
        case "send":
          // An answer: the Button or List row holding it stages it.
          return;
        case "openUrl": {
          // The same check as the hint's, so the hint never names a link this refuses.
          const url = openableLink(action.url);
          if (url === null) throw new Error(`Only http and https links can be opened: ${action.url}`);
          if (!navigate.openUrl(url.href)) throw new Error(`Couldn't open ${url.href}`);
          return;
        }
        case "copy":
          await navigator.clipboard.writeText(action.text);
          toast.success("Copied");
          return;
      }
    },
    [navigate, setValue],
  );

  // Pictures still being read: the block keeps its remembered height until they arrive.
  const [holds, setHolds] = useState(0);
  const holdHeight = useCallback(() => {
    setHolds((count) => count + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      setHolds((count) => count - 1);
    };
  }, []);

  const { roots, diagnostics } = useMemo(() => evaluate(program, state, data), [program, state, data]);
  const lang = useMemo(() => ballotLang(roots), [roots]);
  const words = ballotText(lang);

  // A block that asks keeps its picks until its Send (ui/ballot.ts).
  const asking = useMemo(() => asksQuestion(program), [program]);
  const group = target.kind === "thread" ? `${target.threadId}\n${target.messageId}` : `gallery\n${stateKey}`;
  const held = useHeld(group);
  const question = asking && target.kind === "thread" && target.origin === undefined ? target : null;
  const replaced = useReplacedQuestion(question?.threadId ?? "", question?.reply ?? null, !streaming && !writing && !held);
  const superseded = replaced || answeredBefore;
  const persist = blockKey !== null;
  const own = useBlockBallot(stateKey, persist);
  const current = useMemo(() => (asking ? collectBallot(roots, own.picks, initial, lang) : null), [asking, roots, own.picks, initial, lang]);
  const sheet = target.kind === "thread" ? sheetFor(target.threadId) : GALLERY_SHEET;
  // A block answered before it had a Send of its own stays answered. Only an answer to one of its
  // questions counts: its suggestions (a `Send` button, FollowUps) are on the same sheet.
  const earlier = useBlockAnswers(sheet, stateKey).sent?.filter((answer) => answer.question === null || current?.questions.includes(answer.question));
  const sent = !asking ? null : (own.sent ?? (earlier?.length ? earlier.map((answer) => answer.text).join("\n") : null));
  const locked = asking && (superseded === true || sent !== null);
  // This block's part of the reply's Send.
  // While its message is on the way, a change would be left out of it.
  const sending = useSending(group);

  const runtime = useMemo<UiRuntime>(
    () => ({
      setValue,
      openFile,
      loadImage,
      holdHeight,
      readText,
      loadAudio,
      loadAsset,
      superseded: superseded === true || locked,
      threadId,
      blockKey,
      async run(actions) {
        try {
          for (const action of actions) await runAction(action);
        } catch (cause) {
          toast.error(cause instanceof Error ? cause.message : String(cause));
        }
      },
    }),
    [setValue, openFile, loadImage, holdHeight, readText, loadAudio, loadAsset, superseded, locked, threadId, blockKey, runAction],
  );

  const blockRoot = useRef<HTMLDivElement | null>(null);
  // A question's place in the block: document order of the controls on screen.
  const place = useCallback((question: string) => {
    const placed = [...(blockRoot.current?.querySelectorAll("[data-genui-question]") ?? [])].findIndex(
      (element) => element.getAttribute("data-genui-question") === question,
    );
    return placed === -1 ? UNPLACED : placed;
  }, []);
  const composed = useBlockAnswerTarget(target, stateKey, superseded === true, place);

  const ballot = useMemo<BallotApi | null>(
    () => (asking ? { picks: own.picks, update: own.update, locked: locked || sending, words, initial } : null),
    [asking, own.picks, own.update, locked, sending, words, initial],
  );
  const answers = useMemo<Answers>(() => (ballot === null ? composed : ballotAnswers(ballot, sent !== null)), [ballot, composed, sent]);

  const fence = target.kind === "thread" ? target.fence : 0;
  // Which block its Send's lines answer: its message and its place there.
  const answersTo =
    target.kind === "thread" ? ballotSource(target.messageId, target.place === undefined ? target.fence : target.place) : ballotSource("gallery", 0);
  const send = useMemo(() => target.kind === "thread" ? (text: string) => target.send(text, target.messageId) : null, [target]);
  const origin = target.kind === "thread" ? (target.origin ?? null) : null;
  // As text, so the block registers again only when what it would send changes.
  const collected = current === null ? null : JSON.stringify(current);
  const [mount] = useState(() => Symbol());
  useLayoutEffect(() => {
    if (collected === null) return;
    return register(group, mount, {
      block: stateKey,
      fence,
      source: answersTo,
      ballot: JSON.parse(collected),
      words,
      streaming: streaming || writing,
      superseded: superseded === true,
      sent,
      persist,
      origin,
      send,
    });
  }, [group, mount, collected, stateKey, fence, answersTo, words, streaming, writing, superseded, sent, persist, origin, send]);
  // Memoized elements let React skip the tree when only a parent re-renders.
  const tree = useMemo(() => <RenderNodes nodes={roots} isolate />, [roots]);
  // Built only when the user copies: the block as it reads now, with the photos
  // its searches already found on this page (Project components, which need
  // BB's answer, name themselves instead).
  const markdown = useCallback(() => toMarkdownWithImages(roots, foundImages(imageSearches(roots)), foundWikiPhotos(wikiPhotos(roots))), [roots]);
  // The gallery reads files from its own folder, so they're listed under gallery/.
  const inGallery = gallery !== undefined;
  const files = useMemo(
    () =>
      collectLoads(program).map((request): SourceFile => {
        const loaded = data?.get(dataKey(request));
        return {
          path: inGallery && !request.path.startsWith("/") ? `gallery/${request.path}` : request.path,
          kind: request.raw ? "Snippet" : "Load",
          status: data !== undefined && loaded === undefined ? "reading" : loaded === undefined || loaded.ok ? "read" : { error: loaded.error },
        };
      }),
    [program, data, inGallery],
  );
  const { content, minHeight } = useReservedHeight(
    stateKey,
    holds > 0 || files.some((file) => file.status === "reading"),
    superseded === null,
  );
  const [entrance] = useState(() => {
    const remount = MOUNTED.has(stateKey);
    MOUNTED.add(stateKey);
    return { quietUntil: remount ? performance.now() + REMOUNT_QUIET_MS : 0, stream: newStreamCadence() };
  });
  // During render, before the children that mount with this source run their entrances.
  const tracked = useRef<{ source: string; streaming: boolean } | null>(null);
  if (tracked.current?.source !== source || tracked.current.streaming !== streaming) {
    tracked.current = { source, streaming };
    trackStream(entrance.stream, streaming, performance.now());
  }

  const preview = composed.target === "gallery" ? answersText([...composed.staged.values()]) : null;
  return (
    <UiRuntimeContext value={runtime}>
      <BallotContext value={ballot}>
      <SuggestionAnswersContext value={asking ? composed : null}>
      <AnswersContext value={answers}>
        <EntranceContext value={entrance}>
          <HintProvider>
            <Frame source={source} diagnostics={[...compileDiagnostics, ...diagnostics]} files={files} gallery={gallery} markdown={markdown}>
              {/* Holds the height this block last settled at while what it reads arrives (reservedHeight.ts). */}
              <div ref={blockRoot} style={minHeight === undefined ? undefined : { minHeight }}>
                <div ref={content} className="flex flex-col gap-3">
                  {tree}
                  {asking ? <ReplySend group={group} block={stateKey} /> : null}
                </div>
              </div>
              {preview === null ? null : <AnswersPreview text={preview} />}
            </Frame>
          </HintProvider>
        </EntranceContext>
      </AnswersContext>
      </SuggestionAnswersContext>
      </BallotContext>
    </UiRuntimeContext>
  );
}

/** The reply's one Send, drawn under the last of its asking blocks; Your next move draws its own. */
function ReplySend({ group, block }: { group: string; block: string }) {
  const outside = useContext(SendOutsideContext);
  const last = useBallotGroup(group).at(-1)?.block;
  return outside || last !== block ? null : <BallotSend group={group} />;
}

/**
 * The answers of a block that asks, for the components that pick through
 * `stage` (a List's rows, Findings, Pipeline, Dependencies): the picks stay in
 * the block, and go with its Send.
 */
function ballotAnswers(ballot: BallotApi, sent: boolean): Answers {
  const picks = Object.entries(ballot.picks.choices);
  const staged = new Map(
    picks.map(([question, pick]) => [question, { question, text: pick.text, selection: pick.selection, position: pick.order ?? 0 } as SheetEntry]),
  );
  return {
    target: "ballot",
    staged,
    sent: sent ? picks.map(([question, pick]): SentAnswer => ({ question, text: pick.text })) : null,
    async stage(question, answer) {
      ballot.update((current) => {
        const choices = { ...current.choices };
        if (answer === null) delete choices[question];
        else choices[question] = { text: answer.text, selection: answer.selection === false ? true : answer.selection, order: answer.order };
        return { ...current, choices };
      });
    },
  };
}

/**
 * A block's suggestions on its thread's answer sheet (ui/answerSheet.ts), for
 * blocks that ask nothing, FollowUps and apps: a pick is staged into the
 * composer's draft, sent at once when the thread has no composer on screen,
 * and shown as a preview in the gallery. `position` places a question within
 * its block.
 */
export function useBlockAnswerTarget(
  target: AnswerTarget,
  stateKey: string,
  superseded: boolean,
  position: (question: string) => number,
): Answers {
  const sheet = target.kind === "thread" ? sheetFor(target.threadId) : GALLERY_SHEET;
  const block = useBlockAnswers(sheet, stateKey);
  const mode: Answers["target"] = target.kind === "gallery" ? "gallery" : block.composer ? "composer" : "direct";
  // A later user message after a draft emptied with this block's answers in it: they were sent.
  useEffect(() => {
    if (superseded) sheet.supersede(stateKey);
  }, [superseded, sheet, stateKey, block]);
  const stage = useCallback(
    async (question: string, answer: { readonly text: string; readonly selection: Selection } | null) => {
      if (answer === null) {
        sheet.withdraw(stateKey, question);
        return;
      }
      if (mode === "direct" && target.kind === "thread") {
        // No composer for the thread: the pick is the user's message, as before answers were staged.
        try {
          // Never a Send's source line: only a questionnaire's Send writes one (core/sourceLine.ts).
          await target.send(quoteSourceLines(target.origin === undefined ? answer.text : `${target.origin}\n${answer.text}`));
          sheet.markSent(stateKey, question, answer.text);
        } catch (cause) {
          toast.error(cause instanceof Error ? cause.message : String(cause));
        }
        return;
      }
      sheet.stage({
        block: stateKey,
        question,
        message: target.kind === "thread" ? target.messageId : stateKey,
        reply: target.kind === "thread" ? target.reply : null,
        fence: target.kind === "thread" ? target.fence : 0,
        position: position(question),
        text: answer.text,
        selection: answer.selection,
        origin: target.kind === "thread" ? (target.origin ?? null) : null,
      });
    },
    [sheet, stateKey, mode, target, position],
  );
  return useMemo<Answers>(
    () => ({ staged: block.staged, sent: block.sent, target: mode, stage }),
    [block.staged, block.sent, mode, stage],
  );
}

/** The gallery's stand-in for the composer: what this example's picks would put in the user's message. */
function AnswersPreview({ text }: { text: string }) {
  return (
    <div role="status" className="mt-3 flex min-w-0 flex-col gap-1 rounded-lg bg-surface-recessed px-3 py-2">
      <span className="text-xs font-medium leading-4 text-muted-foreground">In a thread, your message would get</span>
      <p className="m-0 whitespace-pre-wrap text-[13px] leading-5 text-foreground [overflow-wrap:anywhere]">{text}</p>
    </div>
  );
}

/**
 * Stacks the rendered content over its source chrome. In a chat reply that is
 * a Source toggle shown on hover, so replies stay quiet; with `gallery` it is
 * the gallery's footer naming the example, always shown. Both open the same
 * source panel (FrameFooter.tsx).
 */
export function Frame({
  source,
  language = "ui",
  diagnostics,
  files = [],
  gallery,
  markdown,
  children,
}: {
  source: string;
  language?: SourceLanguage;
  diagnostics: readonly Diagnostic[];
  /** What the spec reads with Load and Snippet. */
  files?: readonly SourceFile[];
  /** Set on the gallery page: which example this is. */
  gallery?: GalleryExample;
  /** A rendered ```ui block's current markdown, for "Copy as markdown"; apps and failures have none. */
  markdown?: () => string;
  children: ReactNode;
}) {
  const motion = useMotionScope();
  const inNextMove = useContext(InNextMoveContext);
  // Your next move holds only the question: no margins, no source toggle (the reply keeps both).
  if (inNextMove && gallery === undefined) {
    return (
      <div {...motion} data-bb-image-preview-ignore="" className="group/genui not-prose flex flex-col">
        {children}
      </div>
    );
  }
  // data-bb-image-preview-ignore: the components size and open their own
  // images; an image-preview plugin restyling every <img> would break them.
  return gallery === undefined ? (
    <div {...motion} data-bb-image-preview-ignore="" className="group/genui not-prose my-3 flex flex-col gap-3">
      {children}
      <ReplySource source={source} language={language} files={files} diagnostics={diagnostics} markdown={markdown} />
    </div>
  ) : (
    <div
      {...motion}
      data-bb-image-preview-ignore=""
      role="group"
      aria-label={exampleTitle(gallery)}
      className="group/genui not-prose my-3 flex flex-col gap-1.5"
    >
      {children}
      <GalleryFooter
        example={gallery}
        source={source}
        language={language}
        files={files}
        diagnostics={diagnostics}
        markdown={markdown}
      />
    </div>
  );
}

/** Shown in place of a UI that cannot render, with the reason and its source. */
export function RenderFailure({
  source,
  diagnostics,
  gallery,
}: {
  source: string;
  diagnostics: readonly Diagnostic[];
  gallery?: GalleryExample;
}) {
  return (
    <Frame source={source} diagnostics={diagnostics} gallery={gallery}>
      <div
        role="alert"
        className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-xs"
      >
        <p className="mb-1.5 font-medium text-destructive">This UI couldn't be rendered</p>
        <DiagnosticList diagnostics={diagnostics} />
      </div>
    </Frame>
  );
}
