import { createContext, useContext, useEffect, useId, useRef, useState, type ReactElement, type ReactNode } from "react";
import type { Action, UiNode, Value } from "../../core/types";
import { Button as BaseButton } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { InFormContext, useBallot, type BallotApi } from "../ballot";
import { buttonAnswer, recommendedButton } from "../../core/ballot";
import { isButtonQuestion } from "../../core/buttons";
import { resolveIconName } from "../icons";
import {
  AnswersContext,
  CardDepthContext,
  CardTitleContext,
  InNextMoveContext,
  NodeKeyContext,
  questionClosed,
  sentFor,
  SuggestionAnswersContext,
  useAnswers,
  useUiRuntime,
} from "../runtime";
import {
  finiteNumber,
  formatNumber,
  isAction,
  isBinding,
  isScalar,
  list,
  optionalText,
  text,
  type Props,
} from "../values";
import { ACTION_GLYPHS, actionIntent, sendEffect } from "./action-logic";
import { CheckMark, ErrorLine } from "./display";
// fields.tsx imports this module's field styles; Radio is only used at render time, so the cycle is safe.
import { Radio } from "./fields";
import { ChoiceList, otherChoice, OtherField, withoutOther, type Option } from "./questionnaire";
import { reducedMotion, useEntrance, type Entrance } from "./motion";

export const FOCUS_RING =
  "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

/** Text field and dropdown share one compact field shape. */
export const FIELD = cn(
  "h-8 w-full min-w-0 rounded-md border border-border bg-background text-[13px] text-foreground shadow-[0_1px_2px_rgb(0_0_0/0.04)] transition-shadow duration-150",
  FOCUS_RING,
);

/** The small caption above a control. */
export const CAPTION = "text-xs leading-5 text-muted-foreground";

/** One thumb style for both engines: a white knob with a hairline and a soft drop. */
const THUMB =
  "[&::-webkit-slider-thumb]:size-4 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:border [&::-webkit-slider-thumb]:border-border [&::-webkit-slider-thumb]:bg-background [&::-webkit-slider-thumb]:shadow-[0_1px_3px_rgb(0_0_0/0.18)] [&::-webkit-slider-thumb]:transition-transform active:[&::-webkit-slider-thumb]:scale-110 [&::-moz-range-thumb]:size-4 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border [&::-moz-range-thumb]:border-border [&::-moz-range-thumb]:bg-background [&::-moz-range-thumb]:shadow-[0_1px_3px_rgb(0_0_0/0.18)]";

/** The questionnaire this field is a question of: it is inside a Form of a block that asks. Else null. */
export function useAsked(): BallotApi | null {
  const ballot = useBallot();
  return useContext(InFormContext) ? ballot : null;
}

export function Slider({ props }: { props: Props }) {
  const { setValue } = useUiRuntime();
  const id = useId();
  const binding = props.value;
  if (!isBinding(binding)) return <ErrorLine message="Slider needs a $state binding" />;
  const min = finiteNumber(props.min) ?? 0;
  const max = Math.max(min, finiteNumber(props.max) ?? 100);
  // Integer bounds step by 1; fractional ranges get 100 stops.
  const step =
    finiteNumber(props.step) ??
    (Number.isInteger(min) && Number.isInteger(max) ? 1 : (max - min) / 100);
  const current = finiteNumber(binding.value) ?? min;
  const label = optionalText(props.label);
  const fill = max === min ? 0 : ((Math.min(max, Math.max(min, current)) - min) / (max - min)) * 100;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex h-5 items-center justify-between gap-3 text-xs">
        <label htmlFor={id} className="truncate text-muted-foreground">
          {label}
        </label>
        <span className="text-sm font-semibold leading-5 tabular-nums text-foreground">
          {formatNumber(current)}
        </span>
      </div>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={current}
        aria-label={label === null ? binding.name : undefined}
        onChange={(event) => setValue(binding.name, Number(event.currentTarget.value))}
        // The filled part of the track shows the value at a glance.
        style={{
          background: `linear-gradient(to right, var(--primary) ${fill}%, var(--muted) ${fill}%)`,
        }}
        className={cn(
          "my-1 h-1 w-full cursor-pointer appearance-none rounded-full",
          THUMB,
          "focus-visible:outline-none focus-visible:[&::-webkit-slider-thumb]:ring-2 focus-visible:[&::-webkit-slider-thumb]:ring-ring/30",
        )}
      />
    </div>
  );
}

export function Toggle({ props }: { props: Props }) {
  const { setValue } = useUiRuntime();
  const binding = props.value;
  if (!isBinding(binding)) return <ErrorLine message="Toggle needs a $state binding" />;
  const on = Boolean(binding.value);
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      onClick={() => setValue(binding.name, !on)}
      className="group/switch inline-flex w-fit max-w-full cursor-pointer items-center gap-2 self-start text-sm text-foreground focus-visible:outline-none"
    >
      <span
        className={cn(
          "inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors duration-150 group-focus-visible/switch:ring-1 group-focus-visible/switch:ring-ring",
          on ? "border-transparent bg-primary" : "border-border bg-muted",
        )}
      >
        <span
          className={cn(
            "size-4 rounded-full bg-card shadow-sm transition-transform duration-150 motion-reduce:transition-none",
            on ? "translate-x-4" : "translate-x-0.5",
          )}
        />
      </span>
      <span className="min-w-0 truncate">{text(props.label)}</span>
    </button>
  );
}

/** Segments fit a few short labels; long or many options read better as Radio's vertical list. */
const SEGMENT_MAX_OPTIONS = 5;
const SEGMENT_MAX_LABEL = 24;
const SEGMENT_MAX_TOTAL = 60;

export function Choice({ props }: { props: Props }) {
  const { setValue } = useUiRuntime();
  const labelId = useId();
  const binding = props.value;
  const asked = useAsked();
  if (!isBinding(binding)) return <ErrorLine message="Choice needs a $state binding" />;
  if (asked !== null) return <Radio props={props} />;
  const options = list(props.options);
  const labels = options.map((option) => (isScalar(option) ? String(option) : null));
  const fits =
    options.length <= SEGMENT_MAX_OPTIONS &&
    labels.every((text) => text !== null && text.length <= SEGMENT_MAX_LABEL) &&
    labels.join("").length <= SEGMENT_MAX_TOTAL;
  if (!fits) return <Radio props={props} />;
  const label = optionalText(props.label);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {label === null ? null : (
        <span id={labelId} className="text-xs leading-5 text-muted-foreground">
          {label}
        </span>
      )}
      <div
        role="radiogroup"
        aria-labelledby={label === null ? undefined : labelId}
        className="flex w-fit max-w-full flex-wrap gap-0.5 rounded-lg bg-surface-recessed p-0.5"
      >
        {options
          .filter(isScalar)
          .map((option, index) => {
            const selected = option === binding.value;
            return (
              <button
                // Options are positional; the same value may repeat.
                key={index}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => setValue(binding.name, option)}
                className={cn(
                  "h-7 cursor-pointer rounded-md px-3 text-[13px] transition-[color,background-color,box-shadow] duration-150",
                  FOCUS_RING,
                  selected
                    ? "bg-background font-medium text-foreground shadow-[0_1px_2px_rgb(0_0_0/0.08),0_0_0_0.5px_var(--border)]"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {option === null ? "None" : String(option)}
              </button>
            );
          })}
      </div>
    </div>
  );
}

export function Input({ props }: { props: Props }) {
  const { setValue } = useUiRuntime();
  const id = useId();
  const binding = props.value;
  if (!isBinding(binding)) return <ErrorLine message="Input needs a $state binding" />;
  const label = optionalText(props.label);
  const placeholder = optionalText(props.placeholder);
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {label === null ? null : (
        <label htmlFor={id} className={CAPTION}>
          {label}
        </label>
      )}
      <input
        id={id}
        type="text"
        value={text(binding.value)}
        placeholder={placeholder ?? undefined}
        aria-label={label === null ? (placeholder ?? binding.name) : undefined}
        onChange={(event) => setValue(binding.name, event.currentTarget.value)}
        className={cn(FIELD, "px-2.5 placeholder:text-subtle-foreground")}
      />
    </div>
  );
}

/** A questionnaire lists a single choice of up to this many options; a longer one stays a dropdown. */
const LISTED_MAX_OPTIONS = 8;

/** A native dropdown dressed as a field; option values are positions, so any scalar round-trips. */
export function Select({ props }: { props: Props }) {
  const { setValue } = useUiRuntime();
  const asked = useAsked();
  const id = useId();
  const binding = props.value;
  if (!isBinding(binding)) return <ErrorLine message="Select needs a $state binding" />;
  const label = optionalText(props.label);
  const options = list(props.options).filter(isScalar);
  const selected = options.findIndex((option) => option === binding.value);
  // A questionnaire lists a single choice, with the recommendation and "Other".
  if (asked !== null && options.length <= LISTED_MAX_OPTIONS) return <Radio props={props} />;
  const question = `field:${binding.name}`;
  const other = asked === null ? null : otherChoice(asked, question);
  const otherPicked = other?.value != null;
  const start = asked?.initial[binding.name];
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {label === null ? null : (
        <label htmlFor={id} className={CAPTION}>
          {label}
        </label>
      )}
      <div className="relative min-w-0">
        <select
          id={id}
          value={otherPicked ? "other" : selected < 0 ? "" : String(selected)}
          aria-label={label === null ? binding.name : undefined}
          onChange={(event) => {
            if (event.currentTarget.value === "other") {
              other?.onPick();
              return;
            }
            setValue(binding.name, options[Number(event.currentTarget.value)] ?? null);
            asked?.update((picks) => withoutOther(picks, question));
          }}
          className={cn(FIELD, "cursor-pointer appearance-none truncate pl-2.5 pr-8", selected < 0 && !otherPicked && "text-muted-foreground")}
        >
          {selected < 0 && !otherPicked ? (
            <option value="" disabled>
              {asked?.words.choose ?? "Choose…"}
            </option>
          ) : null}
          {options.map((option, index) => (
            // Options are positional; the same value may repeat.
            <option key={index} value={index}>
              {option === null ? (asked?.words.noOption ?? "None") : String(option)}
              {asked !== null && option === start && start !== "" && start !== null ? ` (${asked.words.recommendedPill})` : ""}
            </option>
          ))}
          {asked === null ? null : <option value="other">{asked.words.other}</option>}
        </select>
        <Icon
          name="ChevronDown"
          aria-hidden
          className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
        />
      </div>
      {other !== null && otherPicked ? <OtherField other={other} /> : null}
    </div>
  );
}

/** Checkboxes over a list state: ticking adds the option (in option order), unticking removes it. */
export function Checklist({ props }: { props: Props }) {
  const { setValue } = useUiRuntime();
  const asked = useAsked();
  const inNextMove = useContext(InNextMoveContext);
  const labelId = useId();
  const binding = props.value;
  if (!isBinding(binding)) return <ErrorLine message="Checklist needs a $state binding" />;
  const label = optionalText(props.label);
  const options = list(props.options).filter(isScalar);
  const picked = list(binding.value);
  const toggle = (option: Value) =>
    setValue(
      binding.name,
      picked.includes(option)
        ? picked.filter((value) => value !== option)
        : [
            ...options.filter((candidate) => candidate === option || picked.includes(candidate)),
            // Values the spec preset that are not options stay, after the options.
            ...picked.filter((value) => !options.some((candidate) => candidate === value)),
          ],
    );
  if (asked !== null) {
    const start = list(asked.initial[binding.name]);
    return (
      <ChoiceList
        label={label}
        multiple
        options={options.map((option, index): Option => ({
          key: String(index),
          text: option === null ? asked.words.noOption : String(option),
          detail: null,
          checked: picked.includes(option),
          recommended: start.includes(option),
          onPick: () => toggle(option),
        }))}
      />
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {label === null ? null : (
        <span id={labelId} className={CAPTION}>
          {label}
        </span>
      )}
      <div
        role="group"
        aria-labelledby={label === null ? undefined : labelId}
        className={inNextMove ? OPTION_LIST : "-mx-1.5 flex min-w-0 flex-col"}
      >
        {options.map((option, index) => {
          const checked = picked.includes(option);
          // Your next move: a numbered line like a Plan's step, filled when ticked.
          if (inNextMove) {
            return (
              <button
                key={index}
                type="button"
                role="checkbox"
                aria-checked={checked}
                onClick={() => toggle(option)}
                className={cn(OPTION_ROW, FOCUS_RING, checked && "bg-surface-recessed")}
              >
                <span
                  aria-hidden
                  className={cn(OPTION_CHIP, checked ? "border-transparent bg-primary text-primary-foreground" : "border-border bg-background text-muted-foreground")}
                >
                  {index + 1}
                </span>
                <span className={OPTION_TEXT}>
                  <span className="font-medium text-foreground">{option === null ? "None" : String(option)}</span>
                </span>
              </button>
            );
          }
          return (
            <button
              // Options are positional; the same value may repeat.
              key={index}
              type="button"
              role="checkbox"
              aria-checked={checked}
              onClick={() => toggle(option)}
              className={cn(
                "flex w-fit max-w-full cursor-pointer items-start gap-2 rounded-md px-1.5 py-1 text-left text-sm leading-5 text-foreground transition-colors duration-150 hover:bg-surface-recessed",
                FOCUS_RING,
              )}
            >
              <span
                aria-hidden
                className={cn(
                  "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors duration-150",
                  checked ? "border-transparent bg-primary text-primary-foreground" : "border-border bg-background",
                )}
              >
                {checked ? <CheckMark className="size-3" /> : null}
              </span>
              <span className="min-w-0 [overflow-wrap:anywhere]">{option === null ? "None" : String(option)}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Your next move's compact options, shared by Buttons, Radio, Checklist and Plan: one
 * bordered list, a row per option with a number chip, the text in 12 px,
 * wrapped in full: an option is never cut off.
 */
export const OPTION_LIST = "flex min-w-0 flex-col divide-y divide-border/60 overflow-hidden rounded-lg border border-border bg-card";
export const OPTION_ROW =
  "flex w-full min-w-0 cursor-pointer items-start gap-2 px-2.5 py-1.5 text-left transition-colors duration-150 hover:bg-state-hover disabled:cursor-default disabled:hover:bg-transparent";
export const OPTION_CHIP =
  "mt-px flex size-[18px] shrink-0 items-center justify-center rounded-[4px] border text-[11px] font-semibold tabular-nums transition-colors duration-150";
export const OPTION_TEXT = "min-w-0 flex-1 text-xs leading-5 [overflow-wrap:anywhere]";

/** An option's label as Your next move shows it: "what · why" keeps the why quieter. */
export function OptionLabel({ text: label }: { text: string }) {
  const split = label.indexOf(" · ");
  if (split < 0) return <span className="font-medium text-foreground">{label}</span>;
  return (
    <>
      <span className="font-medium text-foreground">{label.slice(0, split)}</span>
      <span className="text-muted-foreground">{label.slice(split)}</span>
    </>
  );
}

/** A Button's number in Your next move's option list; null elsewhere. */
const OptionRowContext = createContext<number | null>(null);

/**
 * A button's part in its ButtonGroup: undefined outside every group; null
 * for a button that is not an open choice (links, copies, Set, or a closed
 * question); else whether it is the picked choice and how to toggle it.
 */
const ChoiceContext = createContext<{ readonly pressed: boolean; toggle(text: string): void } | null | undefined>(undefined);

/**
 * A Button wherever it appears: inside a ButtonGroup it is a plain button;
 * anywhere else (a Row cell, a Table cell, a Grid tile) it is a group of one,
 * so a choice button still toggles and folds away once answered.
 */
export function Button({ props }: { props: Props }) {
  const grouped = useContext(ChoiceContext) !== undefined;
  const key = useContext(NodeKeyContext);
  if (grouped) return <ButtonView props={props} />;
  return <ButtonGroup buttons={[{ key, props, element: <ButtonView props={props} /> }]} />;
}

function ButtonView({ props }: { props: Props }) {
  const { run } = useUiRuntime();
  const choice = useContext(ChoiceContext);
  // Inside a nested tile, buttons sit on a tinted surface beside siblings that
  // carry the same action: a filled button per tile is too loud.
  const nested = useContext(CardDepthContext) > 1;
  const [running, setRunning] = useState(false);
  const label = text(props.label);
  const actions: readonly Action[] = props.action === undefined ? [] : list(props.action).filter(isAction);
  const answers = answerTexts(props);
  // A choice stages its answer; its other actions (a Set beside the Send) run when it is picked.
  const picks = choice != null && answers.length > 0;
  const pressed = picks && choice.pressed;
  const filled = props.variant === "primary" && !nested;
  const destructive = props.variant === "destructive";
  const { target } = useAnswers();
  // The hint doesn't quote the label back, unless the button's width cuts it
  // off: measured as the pointer arrives or focus lands, before the hint opens.
  const labelRef = useRef<HTMLSpanElement>(null);
  const [clipped, setClipped] = useState(false);
  const measure = () => {
    const span = labelRef.current;
    if (span !== null) setClipped(span.scrollWidth > span.clientWidth);
  };
  // A button without an action answers with its own label.
  const intended: readonly Action[] = props.action === undefined ? [{ kind: "action", type: "send", text: label }] : actions;
  const { glyph, hint } = actionIntent(intended, {
    send: sendEffect(target, picks, pressed),
    shown: clipped ? undefined : label,
  });
  // The spec's icon says what the button is about, the glyph at its end what
  // pressing it does; a picked choice shows a check instead. An unknown name
  // draws nothing, and an action's glyph is never the spec's icon: it would
  // show twice, or promise another action.
  const named = props.icon === undefined ? null : resolveIconName(text(props.icon));
  const icon = pressed ? "Check" : named === null || ACTION_GLYPHS.has(named) ? null : named;
  const others = actions.filter((action) => action.type !== "send");
  const row = useContext(OptionRowContext);
  const onClick = async () => {
    setRunning(true);
    try {
      if (!picks) await run(others);
      else {
        if (!pressed && others.length > 0) await run(others);
        choice.toggle(answers.join("\n"));
      }
    } finally {
      setRunning(false);
    }
  };
  if (row !== null) {
    // One line of Your next move's option list: the number (filled for the recommended one), the label, what it does.
    return (
      <ActionHint hint={hint} align="end">
        <button
          type="button"
          disabled={running || (!picks && others.length === 0)}
          aria-busy={running || undefined}
          aria-pressed={picks ? pressed : undefined}
          title={label}
          onClick={() => void onClick()}
          className={cn(OPTION_ROW, FOCUS_RING, pressed && "bg-surface-recessed")}
        >
          <span
            aria-hidden
            className={cn(
              OPTION_CHIP,
              filled || pressed ? "border-transparent bg-primary text-primary-foreground" : "border-border bg-background text-muted-foreground",
              destructive && !pressed && "border-destructive/40 text-destructive",
            )}
          >
            {pressed ? <Icon name="Check" className="size-3" /> : row}
          </span>
          <span className={cn(OPTION_TEXT, destructive && "[&>span:first-child]:text-destructive")}>
            <OptionLabel text={label} />
          </span>
          {glyph === null ? null : (
            <span className="pt-0.5">
              <ActionGlyph name={glyph} />
            </span>
          )}
        </button>
      </ActionHint>
    );
  }
  return (
    <ActionHint hint={hint}>
      <BaseButton
        type="button"
        size="sm"
        variant={filled ? "default" : "outline"}
        disabled={running || (!picks && others.length === 0)}
        aria-busy={running || undefined}
        aria-pressed={picks ? pressed : undefined}
        onPointerEnter={measure}
        onFocus={measure}
        onClick={() => void onClick()}
        className={cn(
          "w-fit max-w-full gap-1.5 text-[13px]",
          !filled && "bg-background text-foreground",
          pressed && "ring-2 ring-[var(--color-timeline-accent,var(--primary))] ring-offset-1 ring-offset-background",
          pressed && !filled && "border-transparent bg-surface-recessed",
          destructive &&
            "border-destructive/40 text-destructive hover:bg-destructive/8 hover:text-destructive focus-visible:ring-destructive/60",
        )}
      >
        {icon === null ? null : <Icon name={icon} aria-hidden className="size-3.5 shrink-0" />}
        <span ref={labelRef} className="truncate">
          {label}
        </span>
        {glyph === null ? null : <ActionGlyph name={glyph} />}
      </BaseButton>
    </ActionHint>
  );
}

/** The glyph at the end of a control saying what pressing it does (action-logic.ts), quieter than its label. */
export function ActionGlyph({ name }: { name: string }) {
  return <Icon name={name} aria-hidden className="size-3.5 shrink-0 opacity-60" />;
}

/** How long the pointer rests on a control before its hint shows; a neighbour's then shows at once. */
const HINT_DELAY_MS = 300;

/** True under a HintProvider. */
const HintScope = createContext(false);

/** One tooltip provider for a block's hints (LiveUi), so moving to a neighbouring control doesn't wait again. */
export function HintProvider({ children }: { children: ReactNode }) {
  return (
    <TooltipProvider delayDuration={HINT_DELAY_MS}>
      <HintScope value={true}>{children}</HintScope>
    </TooltipProvider>
  );
}

/**
 * BB's tooltip with what pressing `children` does (actionIntent's hint), on
 * hover or keyboard focus. Without a hint it never opens but keeps the same
 * tree, so an action that changes with state doesn't remount a focused
 * control. Outside a HintProvider it brings its own.
 */
export function ActionHint({
  hint,
  align,
  children,
}: {
  hint: string | null;
  /** "end" over a full-width row, beside its glyph. */
  align?: "center" | "end";
  children: ReactElement;
}) {
  const scoped = useContext(HintScope);
  const [open, setOpen] = useState(false);
  const tooltip = (
    // The hint holds no controls: it closes as the pointer leaves, and clicks pass through to what it covers.
    <Tooltip open={open && hint !== null} onOpenChange={setOpen} disableHoverableContent>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      {hint === null ? null : (
        <TooltipContent
          align={align}
          // The registry's fade and zoom, in and out, hold still when the system asks for reduced motion.
          className="pointer-events-none whitespace-pre-line motion-reduce:animate-none motion-reduce:data-[state=closed]:animate-none"
        >
          {hint}
        </TooltipContent>
      )}
    </Tooltip>
  );
  return scoped ? tooltip : <TooltipProvider delayDuration={HINT_DELAY_MS}>{tooltip}</TooltipProvider>;
}

/** A quiet confirmation of what this UI sent; `text` null reads just "Sent". */
export function SentLine({ text }: { text: string | null }) {
  const ref = useEntrance<HTMLParagraphElement>(SENT_ENTRANCE);
  return (
    <p
      ref={ref}
      role="status"
      title={text ?? undefined}
      className="m-0 flex min-w-0 items-start gap-1.5 text-[13px] leading-5 text-muted-foreground"
    >
      <Icon name="Check" aria-hidden className="mt-[3px] size-3.5 shrink-0" />
      {text === null ? (
        "Sent"
      ) : (
        <>
          <span className="sr-only">You sent: </span>
          <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</span>
        </>
      )}
    </p>
  );
}

/**
 * The one cue under a question whose answer is staged: it is in the user's
 * message, and goes when they send it. In the gallery, where it would go.
 */
export function InMessageLine() {
  const { target } = useAnswers();
  return (
    <p role="status" className="m-0 flex min-w-0 items-center gap-1.5 text-xs leading-4 text-muted-foreground">
      <Icon name="CornerDownRight" aria-hidden className="size-3.5 shrink-0" />
      {target === "gallery" ? "Would go in your message" : "In your message"}
    </p>
  );
}

const SENT_ENTRANCE: Entrance = { keyframes: [{ opacity: 0 }, { opacity: 1 }], duration: 240 };

/** How long answered choices fade before they leave the layout. */
const CHOICE_FADE_MS = 200;

/**
 * Whether `question` is closed (its answer was sent, or the thread moved on)
 * and, once its fade has run, gone. Choices closed before they mounted are
 * gone at once; ones closed on screen fade first.
 */
export function useClosedChoices(question: string): { closed: boolean; gone: boolean } {
  const { superseded } = useUiRuntime();
  const { sent } = useAnswers();
  const closed = questionClosed(sent, question, superseded);
  const [gone, setGone] = useState(closed);
  useEffect(() => {
    if (!closed) {
      setGone(false);
      return;
    }
    const timer = setTimeout(() => setGone(true), reducedMotion() ? 0 : CHOICE_FADE_MS);
    return () => clearTimeout(timer);
  }, [closed]);
  return { closed, gone };
}

export interface GroupedButton {
  readonly key: string;
  readonly props: Props;
  /** The rendered Button, as its parent wraps it. */
  readonly element: ReactNode;
}

/** A button's answer when picked: its Send actions' texts, or its own label when it has no action. */
function answerTexts(props: Props): string[] {
  if (props.action === undefined) return [text(props.label)];
  return list(props.action).flatMap((action) => (isAction(action) && action.type === "send" ? [action.text] : []));
}

/**
 * A run of consecutive Buttons: one wrapping row, and one question. Its
 * choice buttons (Send, or no action) are a single-select toggle: a pick
 * stages its answer in the user's message (useAnswers), picking it again
 * withdraws it, a sibling switches. Once the answer is sent they fold into
 * one line showing it, and once the thread moved on without one they leave.
 * Other buttons (links, copies, local state) run at once and stay.
 * `question` names it where the buttons' keys are not node keys.
 */
export function ButtonGroup(props: { buttons: readonly GroupedButton[]; question?: string }) {
  const ballot = useBallot();
  const inForm = useContext(InFormContext);
  const suggestions = useContext(SuggestionAnswersContext);
  // In a block that asks, choices are a question answered with the Send; a
  // component's own action buttons (`question`) and Send buttons beside the
  // questionnaire stay suggestions for the message field.
  if (
    ballot !== null &&
    props.question === undefined &&
    isButtonQuestion(props.buttons, inForm) &&
    props.buttons.some((button) => buttonAnswer(button.props) !== null)
  ) {
    return <AskedButtons {...props} ballot={ballot} />;
  }
  return suggestions === null ? (
    <StagedButtons {...props} />
  ) : (
    <AnswersContext value={suggestions}>
      <StagedButtons {...props} />
    </AnswersContext>
  );
}

/**
 * A run of Buttons in a questionnaire: its choices (Send, or no action) as a
 * single choice, the primary one preselected as the recommendation, with
 * "Other"; links and copies stay buttons under it.
 */
function AskedButtons({ buttons, ballot }: { buttons: readonly GroupedButton[]; ballot: BallotApi }) {
  const { run } = useUiRuntime();
  const title = useContext(CardTitleContext);
  const question = `buttons:${buttons[0]?.key ?? ""}`;
  const choices = buttons.filter((button) => buttonAnswer(button.props) !== null);
  const rest = buttons.filter((button) => buttonAnswer(button.props) === null);
  const recommended = recommendedButton(choices);
  const picked = ballot.picks.choices[question]?.selection ?? recommended;
  const options = choices.map((button): Option => {
    const label = text(button.props.label);
    const split = label.indexOf(" · ");
    const answer = buttonAnswer(button.props)!;
    return {
      key: button.key,
      text: split < 0 ? label : label.slice(0, split),
      detail: split < 0 ? null : label.slice(split + 3),
      checked: button.key === picked,
      recommended: button.key === recommended,
      destructive: button.props.variant === "destructive",
      onPick: () => {
        // Its other actions (a Set beside the Send) run as it is picked.
        const others = list(button.props.action).filter(isAction).filter((action) => action.type !== "send");
        if (others.length > 0) void run(others);
        ballot.update((picks) => withoutOther({ ...picks, choices: { ...picks.choices, [question]: { text: answer, selection: button.key } } }, question));
      },
    };
  });
  return (
    <div data-button-group="" data-genui-question={question} className="flex min-w-0 flex-col gap-2">
      <ChoiceList label={null} name={title ?? ballot.words.choice} options={options} other={otherChoice(ballot, question)} />
      {rest.length === 0 ? null : (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {rest.map((button) => (
            <ChoiceContext key={button.key} value={null}>
              {button.element}
            </ChoiceContext>
          ))}
        </div>
      )}
    </div>
  );
}

function StagedButtons({ buttons, question: given }: { buttons: readonly GroupedButton[]; question?: string }) {
  const { staged, sent, stage } = useAnswers();
  const inNextMove = useContext(InNextMoveContext);
  const question = given ?? `buttons:${buttons[0]?.key ?? ""}`;
  const texts = buttons.map(({ props }) => answerTexts(props));
  const choice = texts.map((answers) => answers.length > 0);
  const { closed, gone } = useClosedChoices(question);
  const answered = sentFor(sent, question, (answer) => texts.some((answers) => answers.includes(answer)));
  const entry = staged.get(question);
  const picked = entry === undefined ? -1 : buttons.findIndex((button) => button.key === entry.selection);
  const pickedText = picked === -1 ? null : texts[picked].join("\n");
  // A picked button whose Send reads state that changed since: its answer follows.
  useEffect(() => {
    if (closed || entry === undefined || pickedText === null || pickedText === entry.text) return;
    stage(question, { text: pickedText, selection: entry.selection });
  }, [closed, entry, pickedText, question, stage]);
  // The sent line shows beside the question it answered; other runs just fold away.
  const sentHere = answered !== null && gone;
  const shown = choice.some((isChoice) => !(isChoice && gone));
  if (!sentHere && !shown) return null;
  return (
    <div data-button-group="" data-genui-question={choice.some(Boolean) ? question : undefined} className="flex min-w-0 flex-col gap-2">
      {sentHere ? <SentLine text={answered.text} /> : null}
      {shown ? (
        <div className={inNextMove ? OPTION_LIST : "flex min-w-0 flex-wrap items-center gap-2"}>
          {buttons.map((button, index) => {
            const leaving = choice[index] && closed;
            if (leaving && gone) return null;
            const open = choice[index] && !closed;
            return (
              <div
                key={button.key}
                inert={leaving}
                className={cn(
                  "flex min-w-0 max-w-full transition-opacity duration-200 ease-out motion-reduce:transition-none",
                  leaving && "opacity-0",
                )}
              >
                <ChoiceContext
                  value={
                    open
                      ? {
                          pressed: index === picked,
                          toggle: (answer) => stage(question, index === picked ? null : { text: answer, selection: button.key }),
                        }
                      : null
                  }
                >
                  <OptionRowContext value={inNextMove ? index + 1 : null}>{button.element}</OptionRowContext>
                </ChoiceContext>
              </div>
            );
          })}
        </div>
      ) : null}
      {entry !== undefined && !closed ? <InMessageLine /> : null}
    </div>
  );
}
