// A questionnaire's answers: what a block that asks (core/questions.ts) sends
// when the user presses Send. One `Question: answer` line per question, in the
// order the block shows them: a Form's fields, a Plan's steps, DoThis tasks, a
// Decision and each run of choice Buttons. Read from the evaluated tree plus
// what the user picked outside `$state` (Picks), so hidden tabs count too.
import { ballotText, type BallotText, type Lang } from "./ballotText";
import { COMPONENTS, type ComponentName } from "./catalog";
import { readDecision, rankOptions, leaderMargin, readPlan, round } from "./decisions";
import type { Action, Binding, UiNode, Value } from "./types";
import { readTasks } from "./tasks";

/** The inputs a Form collects, in any layout inside it. */
const FIELDS: Partial<Record<ComponentName, true>> = {
  Slider: true,
  Stepper: true,
  Toggle: true,
  Choice: true,
  Radio: true,
  Select: true,
  Checklist: true,
  ListEditor: true,
  Input: true,
  TextArea: true,
  DateInput: true,
  Rating: true,
  OptionCards: true,
  // Only a bound Swatches is a field; a palette has no value to send.
  Swatches: true,
};

/** What the user picked outside `$state`. Question ids: a node key, `buttons:<key>` or `field:<name>`. */
export interface Picks {
  /** A button, row or option picked in place of the default: what it sends, and which control. */
  readonly choices: Readonly<Record<string, { readonly text: string; readonly selection: string | number | true }>>;
  /** "Other" picked instead of the options, with the user's text. */
  readonly other: Readonly<Record<string, string>>;
  /** Plan steps ticked or unticked against their default, by node key then step index. */
  readonly steps: Readonly<Record<string, Readonly<Record<string, boolean>>>>;
  /** DoThis tasks ticked done, by node key. */
  readonly done: Readonly<Record<string, readonly number[]>>;
  /** Decision weights the user moved, by node key. */
  readonly weights: Readonly<Record<string, readonly number[]>>;
}

export const NO_PICKS: Picks = { choices: {}, other: {}, steps: {}, done: {}, weights: {} };

export interface BallotLine {
  readonly label: string;
  readonly answer: string;
}

export interface Ballot {
  readonly lines: readonly BallotLine[];
  /** Something is answered: Send has something to say. */
  readonly answered: boolean;
}

const NUMBER = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

function isNode(value: Value): value is UiNode {
  return typeof value === "object" && value !== null && "kind" in value && value.kind === "node";
}

function isAction(value: Value): value is Action {
  return typeof value === "object" && value !== null && "kind" in value && value.kind === "action";
}

function isBinding(value: Value | undefined): value is Binding {
  return typeof value === "object" && value !== null && "kind" in value && value.kind === "binding";
}

/** One line: line breaks become " / ", so every answer stays on its question's line. */
function oneLine(text: string): string {
  return text.trim().replace(/\s*[\r\n]+\s*/g, " / ");
}

/** A value as message text; "" when empty. */
function say(value: Value, words: BallotText): string {
  if (value === null) return "";
  if (typeof value === "boolean") return value ? words.yes : words.no;
  if (typeof value === "number") return Number.isFinite(value) ? NUMBER.format(value) : "";
  if (typeof value === "string") return oneLine(value);
  if (Array.isArray(value)) return value.map((item) => say(item, words)).filter((item) => item !== "").join(", ");
  return JSON.stringify(value);
}

/** The values a multi-select offers: Checklist scalars, or OptionCards `{value}` (its title when it has none). */
function optionValues(options: Value | undefined): Value[] {
  if (!Array.isArray(options)) return [];
  return options.flatMap((option): Value[] => {
    if (option === null) return [];
    if (typeof option !== "object") return [option];
    if (Array.isArray(option) || "kind" in option) return [];
    const record: Readonly<Record<string, Value>> = option;
    const value = record.value;
    if (value !== undefined && value !== null && typeof value !== "object") return [value];
    return typeof record.title === "string" && record.title.trim() !== "" ? [record.title] : [];
  });
}

/** Components whose answer is a pick among options: left at the agent's, it reads "(recommended)". */
const PICKERS: Partial<Record<ComponentName, true>> = { Choice: true, Radio: true, Select: true, Checklist: true, OptionCards: true };

const sameSet = (a: readonly Value[], b: readonly Value[]): boolean => a.length === b.length && a.every((item) => b.includes(item));

/** The Plan steps kept, by step: the user's tick, else every step but the optional ones. */
export function planChecks(optional: readonly boolean[], toggled: Readonly<Record<string, boolean>> = {}): boolean[] {
  return optional.map((isOptional, index) => toggled[String(index)] ?? !isOptional);
}

/** "1, 2" or the word for none. */
function numbers(list: readonly number[], words: BallotText): string {
  return list.length === 0 ? words.none : list.join(", ");
}

/** What a choice button sends: its Send texts, or its label when it has no action. Null when it is no choice (a link, a copy, a Set). */
export function buttonAnswer(props: Readonly<Record<string, Value>>): string | null {
  const label = typeof props.label === "string" ? props.label : say(props.label ?? null, ballotText("en"));
  if (props.action === undefined) return label;
  const actions = Array.isArray(props.action) ? props.action : [props.action];
  const sends = actions.flatMap((action) => (isAction(action) && action.type === "send" ? [action.text] : []));
  return sends.length === 0 ? null : sends.join(" / ");
}

/**
 * The sibling Buttons that form one question: every run of consecutive
 * Buttons, even of one, keyed as ui/render.tsx keys it.
 */
function buttonRuns(nodes: readonly UiNode[]): Map<number, { readonly question: string; readonly buttons: { readonly key: string; readonly node: UiNode }[] }> {
  const seen = new Set<string>();
  const runs = new Map<number, { question: string; buttons: { key: string; node: UiNode }[] }>();
  let run: { question: string; buttons: { key: string; node: UiNode }[] } | null = null;
  nodes.forEach((node, index) => {
    const key = seen.has(node.key) ? `${node.key}@${index}` : node.key;
    seen.add(node.key);
    if (node.type !== "Button") {
      run = null;
    } else if (run === null) {
      run = { question: `buttons:${key}`, buttons: [{ key, node }] };
      runs.set(index, run);
    } else {
      run.buttons.push({ key, node });
    }
  });
  return runs;
}

interface Walk {
  readonly picks: Picks;
  readonly initial: Readonly<Record<string, Value>>;
  readonly words: BallotText;
  readonly lines: BallotLine[];
  answered: boolean;
}

function add(walk: Walk, label: string, answer: string, real: boolean): void {
  walk.lines.push({ label, answer });
  if (real) walk.answered = true;
}

const marked = (answer: string, recommended: boolean, words: BallotText): string =>
  recommended ? `${answer} (${words.recommended})` : answer;

/** "Other: <text>", and whether the user wrote something. */
function otherAnswer(walk: Walk, label: string, question: string): boolean {
  const text = walk.picks.other[question];
  if (text === undefined) return false;
  const said = oneLine(text);
  add(walk, label, `${walk.words.other}: ${said || `(${walk.words.empty})`}`, said !== "");
  return true;
}

function field(walk: Walk, node: UiNode, binding: Binding): void {
  const { words } = walk;
  const label = (typeof node.props.label === "string" && node.props.label.trim()) || binding.name;
  if (otherAnswer(walk, label, `field:${binding.name}`)) return;
  // An unrated Rating holds 0: no answer, not a zero.
  const given = node.type === "Rating" && binding.value === 0 ? null : binding.value;
  const start = walk.initial[binding.name];
  // A list state with options to pick from is a multi-select (Checklist, OptionCards).
  if (Array.isArray(given) && (node.type === "Checklist" || node.type === "OptionCards")) {
    const options = optionValues(node.props.options);
    const picked = [...options.filter((option) => given.includes(option)), ...given.filter((value) => !options.includes(value))];
    const recommended = Array.isArray(start) && start.length > 0 && sameSet(start, given);
    add(walk, label, marked(say(picked, words) || words.none, recommended, words), true);
    return;
  }
  const text = say(given, words);
  const recommended = PICKERS[node.type as ComponentName] === true && text !== "" && start === given;
  add(walk, label, marked(text || words.none, recommended, words), text !== "");
}

function plan(walk: Walk, node: UiNode): void {
  const read = readPlan(node.props.steps);
  if (read.error !== null || read.steps.length === 0) return;
  const checked = planChecks(read.steps.map((step) => step.optional), walk.picks.steps[node.key]);
  const kept = checked.flatMap((on, index) => (on ? [index + 1] : []));
  const skipped = checked.flatMap((on, index) => (on ? [] : [index + 1]));
  const answer = skipped.length === 0 ? numbers(kept, walk.words) : `${numbers(kept, walk.words)} (${walk.words.skipping} ${skipped.join(", ")})`;
  add(walk, walk.words.steps, answer, true);
}

function doThis(walk: Walk, node: UiNode): void {
  const tasks = readTasks(node.props.tasks);
  if (tasks.length === 0) return;
  const ticked = walk.picks.done[node.key] ?? [];
  const done = tasks.flatMap((_, index) => (ticked.includes(index) ? [index + 1] : []));
  const open = tasks.flatMap((_, index) => (ticked.includes(index) ? [] : [index + 1]));
  const left = `${walk.words.notDone} ${open.join(", ")}`;
  const answer = done.length === 0 ? left : `${walk.words.done} ${done.join(", ")}${open.length === 0 ? "" : ` (${left})`}`;
  add(walk, walk.words.doThis, answer, done.length > 0);
}

/** A Decision's state for its questionnaire: the weights in use, the recommended option (none on a tie) and the picked one. */
export function decisionPick(
  node: { readonly key: string; readonly props: Readonly<Record<string, Value>> },
  picks: Picks,
): { readonly selected: number; readonly recommended: number } | null {
  const read = readDecision(node.props.options, node.props.criteria);
  if (!read.ok || read.model.options.length === 0) return null;
  const weights = read.model.criteria.map((criterion) => criterion.weight);
  const ranked = rankOptions(read.model, weights);
  const recommended = (leaderMargin(ranked)?.tied.length ?? 0) > 0 ? -1 : ranked[0].index;
  const chosen = picks.choices[node.key]?.selection;
  return { selected: typeof chosen === "number" && chosen < read.model.options.length ? chosen : recommended, recommended };
}

function decision(walk: Walk, node: UiNode, label: string): void {
  if (otherAnswer(walk, label, node.key)) return;
  const pick = decisionPick(node, walk.picks);
  const read = readDecision(node.props.options, node.props.criteria);
  if (pick === null || !read.ok) return;
  const { model } = read;
  const name = model.options[pick.selected]?.name;
  if (name === undefined) {
    add(walk, label, walk.words.none, false);
    return;
  }
  const weights = walk.picks.weights[node.key];
  const moved = weights !== undefined && model.criteria.some((criterion, index) => (weights[index] ?? criterion.weight) !== criterion.weight);
  const answer = marked(oneLine(name), pick.selected === pick.recommended, walk.words);
  add(
    walk,
    label,
    moved ? `${answer} (${walk.words.weights}: ${model.criteria.map((criterion, index) => `${criterion.name} ${round(weights[index] ?? criterion.weight, 4)}`).join(", ")})` : answer,
    true,
  );
}

/** A run of Buttons as one single-choice question; the primary one is preselected as the recommendation. */
export function recommendedButton(buttons: readonly { readonly key: string; readonly props: Readonly<Record<string, Value>> }[]): string | null {
  return buttons.find((button) => button.props.variant === "primary" && buttonAnswer(button.props) !== null)?.key ?? null;
}

function buttonRun(walk: Walk, question: string, buttons: readonly { key: string; node: UiNode }[], label: string): void {
  const choices = buttons.flatMap(({ key, node }) => {
    const answer = buttonAnswer(node.props);
    return answer === null ? [] : [{ key, props: node.props, answer }];
  });
  if (choices.length === 0) return;
  if (otherAnswer(walk, label, question)) return;
  const recommended = recommendedButton(choices);
  const chosen = walk.picks.choices[question]?.selection ?? recommended;
  const picked = choices.find((choice) => choice.key === chosen);
  if (picked === undefined) add(walk, label, walk.words.none, false);
  else add(walk, label, marked(oneLine(picked.answer), picked.key === recommended, walk.words), true);
}

/** Picks made on a component that stages its own answers (a List's rows, Findings, Pipeline, Dependencies). */
function componentPicks(walk: Walk, node: UiNode, label: string): void {
  if (node.type === "Button" || node.type === "Decision") return;
  for (const [question, choice] of Object.entries(walk.picks.choices)) {
    if (question === node.key || question.startsWith(`${node.key}/`)) add(walk, label, oneLine(choice.text), true);
  }
}

function visit(walk: Walk, value: Value, title: string | null, inForm: boolean): void {
  if (Array.isArray(value)) {
    for (const item of value) visit(walk, item, title, inForm);
    return;
  }
  if (isNode(value)) {
    visitNode(walk, value, title, inForm);
    return;
  }
  // A Button's action in a data prop (a List row) is not a node; other objects may hold nodes (Table cells are arrays).
}

/** `nodes` rendered side by side (a root list, or a `nodes` prop): its Buttons group into questions. */
function visitSiblings(walk: Walk, nodes: readonly UiNode[], title: string | null, inForm: boolean): void {
  const runs = buttonRuns(nodes);
  nodes.forEach((node, index) => {
    const run = runs.get(index);
    if (run !== undefined) buttonRun(walk, run.question, run.buttons, title ?? walk.words.choice);
    if (node.type !== "Button") visitNode(walk, node, title, inForm);
  });
}

function visitNode(walk: Walk, node: UiNode, title: string | null, inForm: boolean): void {
  if (node.type === "Error" || node.type === "Loading") return;
  const own = node.type === "Card" && typeof node.props.title === "string" ? node.props.title.trim() : "";
  const heading = own === "" ? title : own;
  switch (node.type) {
    case "Button":
      // Alone outside a nodes list (a Table cell): a question of its own.
      buttonRun(walk, `buttons:${node.key}`, [{ key: node.key, node }], heading ?? walk.words.choice);
      return;
    case "Plan":
      plan(walk, node);
      return;
    case "DoThis":
      doThis(walk, node);
      return;
    case "Decision":
      decision(walk, node, heading ?? walk.words.decision);
      return;
  }
  const binding = node.props.value;
  if (inForm && FIELDS[node.type] && isBinding(binding)) {
    field(walk, node, binding);
    return;
  }
  componentPicks(walk, node, heading ?? walk.words.choice);
  const within = inForm || node.type === "Form";
  for (const param of COMPONENTS[node.type].params) {
    const prop = node.props[param.name];
    if (prop === undefined) continue;
    if (param.kind === "nodes" && Array.isArray(prop)) visitSiblings(walk, prop.filter(isNode), heading, within);
    else visit(walk, prop, heading, within);
  }
}

/** The language of a block's questionnaire: its first Form's `lang`. */
export function ballotLang(roots: readonly Value[]): Lang {
  const queue: Value[] = [...roots];
  while (queue.length > 0) {
    const value = queue.shift()!;
    if (Array.isArray(value)) queue.unshift(...value);
    else if (isNode(value)) {
      if (value.type === "Form" && typeof value.props.lang === "string") return value.props.lang === "nb" ? "nb" : "en";
      queue.unshift(...Object.values(value.props));
    }
  }
  return "en";
}

/** The block's answers as they stand. `initial` is the state the block was written with: what the agent recommends. */
export function collectBallot(
  roots: readonly UiNode[],
  picks: Picks,
  initial: Readonly<Record<string, Value>>,
  lang: Lang = ballotLang(roots),
): Ballot {
  const walk: Walk = { picks, initial, words: ballotText(lang), lines: [], answered: false };
  visitSiblings(walk, roots, null, false);
  return { lines: walk.lines, answered: walk.answered };
}

/** The message: one `Question: answer` line each, a repeated question numbered. */
export function ballotMessage(lines: readonly BallotLine[]): string {
  const used = new Map<string, number>();
  return lines
    .map(({ label, answer }) => {
      const name = oneLine(label).replace(/\s*:$/, "");
      const count = (used.get(name) ?? 0) + 1;
      used.set(name, count);
      return `${count === 1 ? name : `${name} (${count})`}: ${answer}`;
    })
    .join("\n");
}
