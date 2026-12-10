// Whether a ```ui block asks the user something: what decides if it is kept
// in front of them until they answer (ui/OpenQuestions.tsx).
import type { Expr, Program } from "./ast";

/** Components whose picks are answers (core/ballot.ts). */
const QUESTION_COMPONENTS: ReadonlySet<string> = new Set(["Form", "Plan", "Decision", "DoThis"]);

/** A Button without an action is a choice: its label is the answer. */
function isChoiceButton(call: Extract<Expr, { type: "call" }>): boolean {
  return call.name === "Button" && call.args.length < 2 && !call.named.some((arg) => arg.name === "action");
}

/**
 * True when what the program renders holds a Form, a Plan, a Decision, DoThis
 * tasks or a Button without an action: in its roots, or in a named value or
 * `$state` they use (an unused one renders nothing). Inputs outside a Form (a calculator's
 * Slider) and FollowUps (suggestions) are not questions.
 */
export function asksQuestion(program: Program): boolean {
  const seen = new Set<string>();
  /** The named value or function `name`; each is read once. */
  const named = (name: string): boolean => {
    const decl = program.named.get(name);
    if (decl === undefined || seen.has(name)) return false;
    seen.add(name);
    return asks(decl.value, new Set());
  };
  /** What `$name` starts as may be a named question. */
  const state = (name: string): boolean => {
    const decl = program.states.find((item) => item.name === name);
    if (decl === undefined || seen.has(`$${name}`)) return false;
    seen.add(`$${name}`);
    return asks(decl.value, new Set());
  };
  /** `bound` are the arrow parameters in scope, which hide a named value. */
  function asks(expr: Expr, bound: ReadonlySet<string>): boolean {
    const one = (inner: Expr): boolean => asks(inner, bound);
    switch (expr.type) {
      case "literal":
        return false;
      case "state":
        return state(expr.name);
      case "ident":
        return !bound.has(expr.name) && named(expr.name);
      case "template":
        return expr.parts.some(one);
      case "list":
        return expr.items.some(one);
      case "object":
        return expr.entries.some((entry) => one(entry.value));
      case "unary":
        return one(expr.operand);
      case "binary":
        return one(expr.left) || one(expr.right);
      case "conditional":
        return one(expr.test) || one(expr.then) || one(expr.else);
      case "member":
        return one(expr.object);
      case "index":
        return one(expr.object) || one(expr.index);
      case "call":
        return QUESTION_COMPONENTS.has(expr.name) || isChoiceButton(expr) || named(expr.name) || expr.args.some(one) || expr.named.some((arg) => one(arg.value));
      case "method":
        return one(expr.object) || expr.args.some(one) || expr.named.some((arg) => one(arg.value));
      case "arrow":
        return asks(expr.body, new Set([...bound, ...expr.params]));
    }
  }
  return program.roots.some((root) => asks(root, new Set()));
}
