// Which Buttons form one question. The renderer draws by these rules and the
// questionnaire (core/ballot.ts) reads by them, so the two can't disagree.
import type { ComponentName } from "./catalog";
import type { UiNode, Value } from "./types";

/**
 * Siblings without a repeat of an error with the same cause: one null (a
 * find that matched nothing) fails every sibling that reads it, so it is
 * said once. Errors without a known cause all stay.
 */
export function oncePerCause(nodes: readonly UiNode[]): readonly UiNode[] {
  const causes = new Set<string>();
  return nodes.filter((node) => {
    const cause = node.type === "Error" ? node.props.cause : undefined;
    if (typeof cause !== "string") return true;
    if (causes.has(cause)) return false;
    causes.add(cause);
    return true;
  });
}

export interface Sibling {
  readonly key: string;
  readonly node: UiNode;
}

/** Siblings side by side: each by itself, but consecutive Buttons together. A repeated key gets its position. */
export function siblingRuns(nodes: readonly UiNode[]): Sibling[][] {
  // A named value used twice under one parent yields the same key twice.
  const seen = new Set<string>();
  const runs: Sibling[][] = [];
  let run: Sibling[] | null = null;
  oncePerCause(nodes).forEach((node, index) => {
    const key = seen.has(node.key) ? `${node.key}@${index}` : node.key;
    seen.add(node.key);
    if (node.type !== "Button") {
      run = null;
      runs.push([{ key, node }]);
    } else if (run === null) {
      run = [{ key, node }];
      runs.push(run);
    } else {
      run.push({ key, node });
    }
  });
  return runs;
}

type Props = Readonly<Record<string, Value>>;

/**
 * Whether a run of Buttons is a question of the questionnaire: it holds a
 * choice (a Button without an action), or sits in a Form. Elsewhere its Send
 * buttons are suggestions for the message field.
 */
export function isButtonQuestion(buttons: readonly { readonly props: Props }[], inForm: boolean): boolean {
  return inForm || buttons.some((button) => button.props.action === undefined);
}

/**
 * Whether `container` draws each child on its own, so each Button there is a
 * question by itself: Tabs and Carousel always do; a Row or a Grid does
 * unless it is all Buttons (a Grid also unless they are no question: its
 * tiles then stay tiles). Everywhere else consecutive Buttons are one run.
 */
export function drawsAlone(container: ComponentName | null, children: readonly UiNode[], inForm: boolean): boolean {
  if (container === "Tabs" || container === "Carousel") return true;
  if (container !== "Row" && container !== "Grid") return false;
  if (!children.every((child) => child.type === "Button")) return true;
  return container === "Grid" && !isButtonQuestion(children, inForm);
}
