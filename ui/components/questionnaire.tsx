// What a questionnaire draws beyond the inputs themselves: its single-choice
// and several-choice lists (with the Recommended pill and "Other"), and the
// one Send under it. The state is in ui/ballot.ts, the message in
// core/ballot.ts.
import { useEffect, useRef, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { toast } from "sonner";
import { Button as BaseButton } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { ballotMessage } from "../../core/ballot";
import { endSend, markSent, startSend, useBallot, useBallotGroup, useHeld, useSending, type BallotApi, type BallotBlock } from "../ballot";
import { TONE_PILL } from "../values";
import { CheckMark } from "./display";
import { CAPTION, FIELD, FOCUS_RING } from "./inputs";

/** The small bold label over a group of the questionnaire. */
export const GROUP_LABEL = "text-xs font-semibold leading-5 text-muted-foreground";

/** A row to tap: at least 40px high. */
export const ROW =
  "flex min-h-10 w-full min-w-0 cursor-pointer items-start gap-2.5 rounded-md px-1.5 py-2.5 text-left text-sm leading-5 text-foreground transition-colors duration-150 hover:bg-surface-recessed disabled:cursor-default disabled:hover:bg-transparent";

export function RecommendedPill({ children }: { children: ReactNode }) {
  return (
    <span className={cn("ml-1.5 inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-1.5 py-px align-[1px] text-[11px] font-medium leading-4", TONE_PILL.good)}>
      {children}
    </span>
  );
}

/** The round dot of a single choice, or the square box of several. */
export function Mark({ checked, square }: { checked: boolean; square: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "mt-0.5 flex size-4 shrink-0 items-center justify-center border transition-colors duration-150",
        square ? "rounded-[4px]" : "rounded-full",
        checked ? "border-transparent bg-primary text-primary-foreground" : "border-border bg-background",
      )}
    >
      {square ? checked ? <CheckMark className="size-3" /> : null : checked ? <span className="size-1.5 rounded-full bg-primary-foreground" /> : null}
    </span>
  );
}

export interface Option {
  readonly key: string;
  readonly text: string;
  readonly detail: string | null;
  readonly checked: boolean;
  readonly recommended: boolean;
  readonly destructive?: boolean;
  onPick(): void;
}

/** "Other" for a single choice: `value` is the typed text while it is picked, else null. */
export interface OtherChoice {
  readonly value: string | null;
  onPick(): void;
  onType(text: string): void;
}

/** The ids and handlers of a question's "Other", in the block's picks. */
export function otherChoice(ballot: BallotApi, question: string): OtherChoice {
  return {
    value: ballot.picks.other[question] ?? null,
    onPick: () => ballot.update((picks) => (picks.other[question] === undefined ? { ...picks, other: { ...picks.other, [question]: "" } } : picks)),
    onType: (text) => ballot.update((picks) => ({ ...picks, other: { ...picks.other, [question]: text } })),
  };
}

/** The picks with `question`'s "Other" put away: a listed option was picked. */
export function withoutOther<T extends { readonly other: Readonly<Record<string, string>> }>(picks: T, question: string): T {
  if (picks.other[question] === undefined) return picks;
  const other = { ...picks.other };
  delete other[question];
  return { ...picks, other };
}

const ARROWS: Readonly<Record<string, number>> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 };

/** The text of a picked "Other". */
export function OtherField({ other, className, ref }: { other: OtherChoice; className?: string; ref?: Ref<HTMLInputElement> }) {
  const ballot = useBallot();
  return (
    <input
      ref={ref}
      type="text"
      value={other.value ?? ""}
      disabled={ballot?.locked}
      placeholder={ballot?.words.otherPlaceholder}
      aria-label={ballot?.words.other}
      onChange={(event) => other.onType(event.currentTarget.value)}
      className={cn(FIELD, "h-10 px-2.5 placeholder:text-subtle-foreground", className)}
    />
  );
}

/** The "Other" row and its text field, focused when the row is picked. */
export function OtherRow({ other, multiple = false, tabIndex }: { other: OtherChoice; multiple?: boolean; tabIndex?: number }) {
  const ballot = useBallot();
  const field = useRef<HTMLInputElement>(null);
  const focus = useRef(false);
  const picked = other.value !== null;
  useEffect(() => {
    if (picked && focus.current) field.current?.focus();
    focus.current = false;
  }, [picked]);
  return (
    <div className="flex min-w-0 flex-col">
      <button
        type="button"
        role={multiple ? "checkbox" : "radio"}
        aria-checked={picked}
        tabIndex={tabIndex}
        disabled={ballot?.locked}
        onClick={() => {
          focus.current = true;
          if (picked) field.current?.focus();
          else other.onPick();
        }}
        className={cn(ROW, FOCUS_RING)}
      >
        <Mark checked={picked} square={multiple} />
        <span className="min-w-0">{ballot?.words.other}</span>
      </button>
      {picked ? <OtherField ref={field} other={other} className="ml-[2.125rem] mr-1.5 w-[calc(100%-2.5rem)]" /> : null}
    </div>
  );
}

/** A question's options as tappable rows: radios, or boxes when several may be picked. */
export function ChoiceList({
  label,
  name,
  options,
  multiple = false,
  other,
}: {
  label: string | null;
  /** The question, for a list that shows no label of its own. */
  name?: string;
  options: readonly Option[];
  multiple?: boolean;
  other?: OtherChoice | null;
}) {
  const ballot = useBallot();
  const group = useRef<HTMLDivElement>(null);
  const checked = options.findIndex((option) => option.checked);
  // Roving focus for radios: Tab lands on the picked row, else the first.
  const focusable = other?.value != null ? options.length : Math.max(0, checked);
  const onKeyDown = (event: KeyboardEvent) => {
    const delta = ARROWS[event.key];
    const radios = Array.from(group.current?.querySelectorAll<HTMLElement>('[role="radio"]') ?? []);
    const from = radios.indexOf(event.target as HTMLElement);
    if (delta === undefined || from < 0) return;
    event.preventDefault();
    const to = (from + delta + radios.length) % radios.length;
    radios[to]?.focus();
    if (to < options.length) options[to]?.onPick();
    else other?.onPick();
  };
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      {label === null ? null : <span className={GROUP_LABEL}>{label}</span>}
      <div
        ref={group}
        role={multiple ? "group" : "radiogroup"}
        aria-label={label ?? name}
        onKeyDown={multiple ? undefined : onKeyDown}
        className="-mx-1.5 flex min-w-0 flex-col"
      >
        {options.map((option, index) => {
          const picked = option.checked && other?.value == null;
          return (
            <button
              key={option.key}
              type="button"
              role={multiple ? "checkbox" : "radio"}
              aria-checked={picked}
              tabIndex={multiple || index === focusable ? undefined : -1}
              disabled={ballot?.locked}
              onClick={option.onPick}
              className={cn(ROW, FOCUS_RING)}
            >
              <Mark checked={picked} square={multiple} />
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className={cn("[overflow-wrap:anywhere]", option.destructive && "text-destructive")}>
                  {option.text}
                  {option.recommended ? <RecommendedPill>{ballot?.words.recommendedPill}</RecommendedPill> : null}
                </span>
                {option.detail === null ? null : <span className="whitespace-pre-wrap text-xs leading-4 text-muted-foreground [overflow-wrap:anywhere]">{option.detail}</span>}
              </span>
            </button>
          );
        })}
        {other == null ? null : <OtherRow other={other} multiple={multiple} tabIndex={multiple || focusable === options.length ? undefined : -1} />}
      </div>
    </div>
  );
}

/** What a set of blocks would send now. */
function messageOf(blocks: readonly BallotBlock[]): string {
  const origin = blocks.find((block) => block.origin !== null)?.origin ?? null;
  return ballotMessage(
    blocks.map(({ ballot, source, words }) => ({ lines: ballot.lines, source, words })),
    origin,
  );
}

/**
 * The one Send of a reply's questionnaire (or of the box's), which posts every
 * block's answers as the user's message. Then it shows what was sent, and the
 * blocks stay as they were answered.
 */
export function BallotSend({ group }: { group: string }) {
  const blocks = useBallotGroup(group);
  // Shared by every Send of the group (the reply's and the box's): one message.
  const sending = useSending(group);
  const held = useHeld(group);
  const first = blocks[0];
  if (first === undefined) return null;
  const { words } = first;
  const gallery = first.send === null;
  const sent = blocks.find((block) => block.sent !== null)?.sent ?? null;
  const done = sent !== null;
  // The thread moved on without an answer: nothing left to send.
  if (sent === null && blocks.every((block) => block.superseded)) return null;
  const counts = blocks.flatMap(({ ballot }) => ballot.findingYes ?? []);
  const sendLabel = counts.length ? `${words.send} · ${counts.reduce((sum, count) => sum + count, 0)} ${words.yes.toLowerCase()}` : words.send;
  const answered = blocks.some((block) => block.ballot.answered);
  // A later block of a reply still being written is not on screen yet: nothing goes until it is finished.
  const streaming = held !== null || blocks.some((block) => block.streaming);
  const blank = blocks.some((block) => block.ballot.blank);
  const why = done ? null : held === "failing" ? words.partMissing : blank ? words.writeOther : !answered ? words.nothingPicked : streaming ? words.stillWriting : null;
  const send = async () => {
    if (!startSend(group)) return;
    const message = messageOf(blocks);
    try {
      await first.send?.(message);
      for (const block of blocks) markSent(block.block, block.persist, message);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      endSend(group);
    }
  };
  const preview = gallery && !done ? messageOf(blocks) : null;
  return (
    <div data-genui-send="" className="flex min-w-0 flex-col gap-2">
      {done ? (
        <p role="status" className="m-0 whitespace-pre-wrap rounded-lg bg-surface-recessed px-3 py-2 text-[13px] leading-5 text-muted-foreground [overflow-wrap:anywhere]">
          {sent}
        </p>
      ) : null}
      {preview === null || preview === "" ? null : (
        <div role="status" className="flex min-w-0 flex-col gap-1 rounded-lg bg-surface-recessed px-3 py-2">
          <span className="text-xs font-medium leading-4 text-muted-foreground">In a thread, Send would post</span>
          <p className="m-0 whitespace-pre-wrap text-[13px] leading-5 text-foreground [overflow-wrap:anywhere]">{preview}</p>
        </div>
      )}
      <div className="flex min-w-0 items-center justify-end gap-3">
        {why === null ? null : <span className={cn(CAPTION, "min-w-0 flex-1")}>{why}</span>}
        <BaseButton
          type="button"
          size="sm"
          disabled={done || sending || streaming || blank || !answered}
          aria-busy={sending || undefined}
          onClick={() => void send()}
          className="h-10 w-fit min-w-24 shrink-0 gap-1.5 px-5 text-[13px] font-semibold"
        >
          {done ? <Icon name="Check" aria-hidden className="size-3.5 shrink-0" /> : null}
          {done ? words.sent : sendLabel}
        </BaseButton>
      </div>
    </div>
  );
}
