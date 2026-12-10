// DoThis tasks, read from their props: things only the person can do, each with
// its exact steps. Shared by the renderer, the answers (core/ballot.ts) and
// the markdown fallback.
import { isPlainObject } from "./evaluate";
import type { Value } from "./types";

/** One step of a task: markdown text, or a command to run (copyable), with a line about it. */
export interface TaskStep {
  readonly run: string | null;
  readonly text: string | null;
}

export interface Task {
  /** The author's own name for the task, which keeps its tick when titles repeat. */
  readonly id: string | null;
  readonly title: string;
  readonly detail: string | null;
  readonly steps: readonly TaskStep[];
}

type Fields = { readonly [key: string]: Value | undefined };

function str(value: Value | undefined): string {
  if (typeof value === "string") return value.trim();
  return typeof value === "number" && Number.isFinite(value) ? String(value) : "";
}

function step(value: Value): TaskStep | null {
  if (!isPlainObject(value)) {
    const text = str(value);
    return text === "" ? null : { run: null, text };
  }
  // Widened to read by key: narrowing keeps Action shapes.
  const fields: Fields = value;
  const run = str(fields.run);
  const text = str(fields.text);
  return run === "" && text === "" ? null : { run: run === "" ? null : run, text: text === "" ? null : text };
}

/** `[{title, detail?, steps?: [markdown | {run, text?}]}]`; a bare string is a title. Items without a title are left out. */
export function readTasks(value: Value | undefined): Task[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: Value): Task[] => {
    if (!isPlainObject(item)) {
      const title = str(item);
      return title === "" ? [] : [{ id: null, title, detail: null, steps: [] }];
    }
    const fields: Fields = item;
    const title = str(fields.title);
    if (title === "") return [];
    const detail = str(fields.detail);
    const steps: readonly Value[] = Array.isArray(fields.steps) ? fields.steps : fields.steps === undefined ? [] : [fields.steps];
    return [{ id: str(fields.id) || null, title, detail: detail === "" ? null : detail, steps: steps.flatMap((entry: Value) => step(entry) ?? []) }];
  });
}
