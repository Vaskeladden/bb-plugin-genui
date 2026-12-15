// A questionnaire's answers: what a block that asks (core/questions.ts) sends
// when the user presses Send. One `Question: answer` line per question, in the
// order the block shows them: a Form's fields, a Plan's steps, DoThis tasks, a
// Decision and each run of choice Buttons. Read from the evaluated tree plus
// what the user picked outside `$state` (Picks), so hidden tabs count too.
import { ballotText, type BallotText, type Lang } from "./ballotText";
import { quoteSourceLines } from "./sourceLine";
import { drawsAlone, isButtonQuestion, siblingRuns, type Sibling } from "./buttons";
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
  /** A button, row or option picked in place of the default: what it sends, which control, and its place on screen among its component's picks. */
  readonly choices: Readonly<Record<string, { readonly text: string; readonly selection: string | number | true; readonly order?: number }>>;
  /** "Other" picked instead of the options, with the user's text. */
  readonly other: Readonly<Record<string, string>>;
  /** Plan steps ticked or unticked against their default, by node key then the step's id (titleIds). */
  readonly steps: Readonly<Record<string, Readonly<Record<string, boolean>>>>;
  /** DoThis tasks ticked done, by node key: the tasks' ids (titleIds). */
  readonly done: Readonly<Record<string, readonly string[]>>;
  /** Decision weights the user moved, by node key. */
  readonly weights: Readonly<Record<string, readonly number[]>>;
}

export const NO_PICKS: Picks = { choices: {}, other: {}, steps: {}, done: {}, weights: {} };

export interface BallotLine {
  readonly label: string;
  readonly answer: string;
}

export interface Ballot {
  /** Omitted for an ordinary questionnaire. */
  readonly findingYes?: number;
  readonly lines: readonly BallotLine[];
  /** Something is answered: Send has something to say. */
  readonly answered: boolean;
  /** An "Other" is picked with nothing written in it: nothing is sent until it is. */
  readonly blank: boolean;
  /** The keys of the questions it renders, as the answer sheet knew them before a block had its own Send. */
  readonly questions: readonly string[];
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

/** One line: every run of line terminators becomes " / ", so every answer stays on its question's line. */
export function oneLine(text: string): string {
  return text.replace(/^[\s\u0085]+|[\s\u0085]+$/gu, "").replace(/[^\S\r\n\v\f\u2028\u2029]*[\r\n\v\f\u0085\u2028\u2029][\s\u0085]*/gu, " / ");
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
const PICKERS: Partial<Record<ComponentName, true>> = { Choice: true, Radio: true, Select: true, Checklist: true, OptionCards: true, Swatches: true };

const sameSet = (a: readonly Value[], b: readonly Value[]): boolean => a.length === b.length && a.every((item) => b.includes(item));

/**
 * What a tick is stored under: the item's `id`, else its title, so it stays on
 * its item when the list changes. A repeated one is told apart by its count,
 * which a reorder moves: ids make repeated titles stable.
 */
export function titleIds(items: readonly { readonly id?: string | null; readonly title: string }[]): string[] {
  const seen = new Map<string, number>();
  return items.map(({ id, title }) => {
    // A tab apart from titles, which are trimmed: no title starts with one.
    const name = id == null ? title : `\t${id}`;
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    return count === 1 ? name : `${name}\n${count}`;
  });
}

/** The Plan steps kept, by step: the user's tick, else every step but the optional ones. */
export function planChecks(
  steps: readonly { readonly id?: string | null; readonly title: string; readonly optional: boolean }[],
  toggled: Readonly<Record<string, boolean>> = {},
): boolean[] {
  const ids = titleIds(steps);
  return steps.map((step, index) => (Object.hasOwn(toggled, ids[index]!) ? toggled[ids[index]!]! : !step.optional));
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

interface Walk {
  findingYes?: number;
  readonly picks: Picks;
  readonly initial: Readonly<Record<string, Value>>;
  readonly words: BallotText;
  readonly lines: BallotLine[];
  answered: boolean;
  blank: boolean;
  readonly questions: string[];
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
  if (said === "") walk.blank = true;
  add(walk, label, `${walk.words.other}: ${said || `(${walk.words.empty})`}`, said !== "");
  return true;
}

function field(walk: Walk, node: UiNode, binding: Binding): void {
  const { words } = walk;
  let label = (typeof node.props.label === "string" && node.props.label.trim()) || binding.name;
  const question = `field:${binding.name}`;
  const key = node.props.finding;
  if (node.type === "Radio" && typeof key === "string" && key.trim()) {
    // Keep the finding key in the Send echo, out of the visible question.
    const marker = `(${key.trim()})`;
    if (!label.toLowerCase().includes(marker.toLowerCase())) label += ` ${marker}`;
    const yes = binding.value === "Ja" && walk.picks.other[question] === undefined;
    walk.findingYes = (walk.findingYes ?? 0) + Number(yes);
  }
  if (otherAnswer(walk, label, question)) return;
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
  const checked = planChecks(read.steps, walk.picks.steps[node.key]);
  const kept = checked.flatMap((on, index) => (on ? [index + 1] : []));
  const skipped = checked.flatMap((on, index) => (on ? [] : [index + 1]));
  const answer = skipped.length === 0 ? numbers(kept, walk.words) : `${numbers(kept, walk.words)} (${walk.words.skipping} ${skipped.join(", ")})`;
  add(walk, walk.words.steps, answer, true);
}

function doThis(walk: Walk, node: UiNode): void {
  const tasks = readTasks(node.props.tasks);
  if (tasks.length === 0) return;
  const ticked = walk.picks.done[node.key] ?? [];
  const ids = titleIds(tasks);
  const done = ids.flatMap((id, index) => (ticked.includes(id) ? [index + 1] : []));
  const open = ids.flatMap((id, index) => (ticked.includes(id) ? [] : [index + 1]));
  const left = `${walk.words.notDone} ${open.join(", ")}`;
  const answer = done.length === 0 ? left : `${walk.words.done} ${done.join(", ")}${open.length === 0 ? "" : ` (${left})`}`;
  add(walk, walk.words.doThis, answer, done.length > 0);
}

/**
 * A Decision's state for its questionnaire: the recommended option (the leader
 * under the weights it was written with; none on a tie) and the selected one,
 * the user's pick, else the leader under the weights as they now are.
 */
export function decisionPick(
  node: { readonly key: string; readonly props: Readonly<Record<string, Value>> },
  picks: Picks,
): { readonly selected: number; readonly recommended: number } | null {
  const read = readDecision(node.props.options, node.props.criteria);
  if (!read.ok || read.model.options.length === 0) return null;
  const { model } = read;
  const leader = (weights: readonly number[]) => {
    const ranked = rankOptions(model, weights);
    return (leaderMargin(ranked)?.tied.length ?? 0) > 0 ? -1 : ranked[0].index;
  };
  const written = model.criteria.map((criterion) => criterion.weight);
  const moved = picks.weights[node.key];
  const chosen = picks.choices[node.key]?.selection;
  return {
    selected: typeof chosen === "number" && chosen < model.options.length ? chosen : leader(written.map((weight, index) => moved?.[index] ?? weight)),
    recommended: leader(written),
  };
}

/** "Cost 5, Speed 3" when the user moved a Decision's weights, else null. */
function movedWeights(walk: Walk, node: UiNode): string | null {
  const read = readDecision(node.props.options, node.props.criteria);
  const weights = walk.picks.weights[node.key];
  if (!read.ok || weights === undefined) return null;
  const { criteria } = read.model;
  if (!criteria.some((criterion, index) => (weights[index] ?? criterion.weight) !== criterion.weight)) return null;
  return criteria.map((criterion, index) => `${criterion.name} ${round(weights[index] ?? criterion.weight, 4)}`).join(", ");
}

function decision(walk: Walk, node: UiNode, label: string): void {
  const weights = movedWeights(walk, node);
  if (otherAnswer(walk, label, node.key)) {
    // "Other" answers the question; the weights the user moved still go.
    if (weights !== null) add(walk, `${label.replace(/\s*:$/, "")} (${walk.words.weights})`, weights, false);
    return;
  }
  const pick = decisionPick(node, walk.picks);
  const read = readDecision(node.props.options, node.props.criteria);
  if (pick === null || !read.ok) return;
  const name = read.model.options[pick.selected]?.name;
  const answer = name === undefined ? walk.words.none : marked(oneLine(name), pick.selected === pick.recommended, walk.words);
  add(walk, label, weights === null ? answer : `${answer} (${walk.words.weights}: ${weights})`, name !== undefined || weights !== null);
}

/** A run of Buttons as one single-choice question; the primary one is preselected as the recommendation. */
export function recommendedButton(buttons: readonly { readonly key: string; readonly props: Readonly<Record<string, Value>> }[]): string | null {
  return buttons.find((button) => button.props.variant === "primary" && buttonAnswer(button.props) !== null)?.key ?? null;
}

function buttonRun(walk: Walk, buttons: readonly Sibling[], title: string | null, inForm: boolean): void {
  if (!isButtonQuestion(buttons.map(({ node }) => node), inForm)) return;
  const question = `buttons:${buttons[0]!.key}`;
  const label = title ?? walk.words.choice;
  const choices = buttons.flatMap(({ key, node }) => {
    const answer = buttonAnswer(node.props);
    return answer === null ? [] : [{ key, props: node.props, answer }];
  });
  if (choices.length === 0) return;
  walk.questions.push(question);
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
  const own = Object.entries(walk.picks.choices).filter(([question]) => question === node.key || question.startsWith(`${node.key}/`));
  // As they stand on screen, not as they were clicked.
  own.sort(([, a], [, b]) => (a.order ?? 0) - (b.order ?? 0));
  for (const [, choice] of own) add(walk, label, oneLine(choice.text), true);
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

/** The nodes a `container` (null: the block itself) draws: its Buttons group into questions as drawn. */
function visitSiblings(walk: Walk, container: ComponentName | null, nodes: readonly UiNode[], title: string | null, inForm: boolean): void {
  const runs = drawsAlone(container, nodes, inForm) ? nodes.map((node) => [{ key: node.key, node }]) : siblingRuns(nodes);
  for (const run of runs) {
    if (run[0]!.node.type === "Button") buttonRun(walk, run, title, inForm);
    else visitNode(walk, run[0]!.node, title, inForm);
  }
}

function visitNode(walk: Walk, node: UiNode, title: string | null, inForm: boolean): void {
  if (node.type === "Error" || node.type === "Loading") return;
  const own = node.type === "Card" && typeof node.props.title === "string" ? node.props.title.trim() : "";
  const heading = own === "" ? title : own;
  switch (node.type) {
    case "Button":
      // Alone outside a nodes list (a Table cell): a question of its own.
      buttonRun(walk, [{ key: node.key, node }], heading, inForm);
      return;
    case "Plan":
      walk.questions.push(node.key);
      plan(walk, node);
      return;
    case "DoThis":
      walk.questions.push(node.key);
      doThis(walk, node);
      return;
    case "Decision":
      walk.questions.push(node.key);
      decision(walk, node, heading ?? walk.words.decision);
      return;
  }
  const binding = node.props.value;
  if (inForm && FIELDS[node.type] && isBinding(binding)) {
    field(walk, node, binding);
    return;
  }
  if (node.type === "Form") walk.questions.push(node.key);
  componentPicks(walk, node, heading ?? walk.words.choice);
  const within = inForm || node.type === "Form";
  for (const param of COMPONENTS[node.type].params) {
    const prop = node.props[param.name];
    if (prop === undefined) continue;
    if (param.kind === "nodes" && Array.isArray(prop)) visitSiblings(walk, node.type, prop.filter(isNode), heading, within);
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
  const walk: Walk = { picks, initial, words: ballotText(lang), lines: [], answered: false, blank: false, questions: [] };
  visitSiblings(walk, null, roots, null, false);
  return { lines: walk.lines, answered: walk.answered, blank: walk.blank, questions: walk.questions, findingYes: walk.findingYes };
}

/**
 * The agent message's item id in BB's conversation row id (the `message.id` a
 * fence renderer gets, `<thread>:assistant:kind:assistant|turn:<turn>|parent:<parent>|item:<item>`):
 * the `data.item.id` of the message's `item/completed` event, which a plugin
 * server reads with `threads.events.list`.
 */
const ROW_ITEM = /\|item:([A-Za-z0-9._-]+)$/;

/**
 * Which block a Send's lines answer: `<message>#<n>`. The message is its item
 * id; a block not in a thread message (a status board's `board:<id>`, a
 * background copy's `copy:<id>`) or a row id of another shape keeps its whole
 * id, without spaces, which no thread message's item id can be.
 *
 * `place` is the block's place among the message text's top-level ```ui
 * fences as `findFences` (core/fences.ts) finds them, from 0; `n` counts from
 * 1. A stored `::ui` passes 1000 and up (ui/storedUi.ts): its `n` (1001 and
 * up) is the order this page met its directives in, which no reader of the
 * text can reproduce, so a consumer never accepts an `n` above 1000. Null: the
 * block is no such fence (BB rendered a ```ui findFences does not count, such
 * as one in a quote), or the message text could not be found; it is named
 * `#?`, which names no block.
 */
export function ballotSource(messageId: string, place: number | null): string {
  const message = ROW_ITEM.exec(messageId)?.[1] ?? messageId.replace(/\s+/g, "");
  return `${message}#${place === null ? "?" : place + 1}`;
}

/** One block's part of a Send: its answers, the block they answer (`ballotSource`), and its words. */
export interface BallotPart {
  readonly lines: readonly BallotLine[];
  readonly source: string;
  readonly words: BallotText;
}

/**
 * The message: one `Question: answer` line each, a question repeated within
 * a block numbered («Cache (2)»), and after each block's answers the line that
 * says which block they answer («Answer to form <message>#<n>»). Every line is
 * one line, so no answer and no `origin` (the line above answers from outside
 * the chat) can put a line of its own in the message, and one that starts as
 * a source line is quoted (core/sourceLine.ts): the source lines are the only
 * lines that do.
 */
export function ballotMessage(parts: readonly BallotPart[], origin: string | null = null): string {
  const lines = origin === null ? [] : [quoteSourceLines(oneLine(origin))];
  for (const { lines: answers, source, words } of parts) {
    const used = new Map<string, number>();
    for (const { label, answer } of answers) {
      const name = oneLine(label).replace(/\s*:$/, "");
      const count = (used.get(name) ?? 0) + 1;
      used.set(name, count);
      lines.push(quoteSourceLines(`${count === 1 ? name : `${name} (${count})`}: ${oneLine(answer)}`));
    }
    lines.push(`${words.answerTo} ${source}`);
  }
  return lines.join("\n");
}
