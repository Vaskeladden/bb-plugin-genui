// Things only the user can do (approve a grant, run a command): each with its
// exact steps and a box to tick once done. The ticks are answers
// (core/ballot.ts).
import { Markdown } from "@get-bb/plugin-sdk/app";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { readTasks, type TaskStep } from "../../core/tasks";
import { useContext } from "react";
import { titleIds } from "../../core/ballot";
import { useBallot } from "../ballot";
import { NodeKeyContext, useUiRuntime } from "../runtime";
import type { Props } from "../values";
import { FOCUS_RING } from "./inputs";
import { ICON_BUTTON, QuietLine } from "./projectKit";
import { GROUP_LABEL, Mark, ROW } from "./questionnaire";

function Step({ step, number }: { step: TaskStep; number: number }) {
  const { run } = useUiRuntime();
  const words = useBallot()?.words;
  const command = step.run;
  return (
    <li className="flex min-w-0 gap-2 text-[13px] leading-5">
      <span aria-hidden className="shrink-0 tabular-nums text-muted-foreground">
        {number}.
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {step.text === null ? null : <Markdown content={step.text} className="min-w-0 text-[13px] text-foreground [overflow-wrap:anywhere]" />}
        {command === null ? null : (
          <div className="flex min-w-0 items-start gap-1 rounded-md bg-surface-recessed py-1 pl-2.5 pr-1">
            <code className="min-w-0 flex-1 whitespace-pre-wrap py-2 font-mono text-xs leading-5 text-foreground [overflow-wrap:anywhere]">{command}</code>
            <button
              type="button"
              title={words?.copyCommand ?? "Copy command"}
              aria-label={words?.copyCommand ?? "Copy command"}
              // Reading and copying stay possible once the answers are sent.
              onClick={() => void run([{ kind: "action", type: "copy", text: command }])}
              className={cn(ICON_BUTTON, "size-10 shrink-0")}
            >
              <Icon name="Copy" aria-hidden className="size-4" />
            </button>
          </div>
        )}
      </div>
    </li>
  );
}

export function DoThis({ props }: { props: Props }) {
  const ballot = useBallot();
  const key = useContext(NodeKeyContext);
  const tasks = readTasks(props.tasks);
  if (tasks.length === 0) return <QuietLine icon="ListTodo">{ballot?.words.nothingToDo ?? "Nothing to do."}</QuietLine>;
  const ticked = ballot?.picks.done[key] ?? [];
  const ids = titleIds(tasks);
  const toggle = (id: string) =>
    ballot?.update((picks) => {
      const done = picks.done[key] ?? [];
      const next = done.includes(id) ? done.filter((item) => item !== id) : [...done, id];
      return { ...picks, done: { ...picks.done, [key]: next } };
    });
  const label = ballot?.words.doThis ?? "Do this";
  return (
    <section aria-label={label} data-genui-question={key} className="flex min-w-0 flex-col gap-0.5">
      <span className={GROUP_LABEL}>{label}</span>
      <ol className="-mx-1.5 m-0 flex min-w-0 list-none flex-col p-0">
        {tasks.map((task, index) => {
          const checked = ticked.includes(ids[index]!);
          return (
            <li key={index} className="flex min-w-0 flex-col">
              <button
                type="button"
                role="checkbox"
                aria-checked={checked}
                aria-label={task.title}
                // Not in a fieldset, so a sent questionnaire says so itself.
                disabled={ballot === null || ballot.locked}
                onClick={() => toggle(ids[index]!)}
                className={cn(ROW, FOCUS_RING)}
              >
                <Mark checked={checked} square />
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="font-medium [overflow-wrap:anywhere]">{task.title}</span>
                  {task.detail === null ? null : <span className="text-xs leading-4 text-muted-foreground [overflow-wrap:anywhere]">{task.detail}</span>}
                </span>
              </button>
              {task.steps.length === 0 ? null : (
                <ol aria-label={task.title} className="m-0 flex min-w-0 list-none flex-col gap-1.5 pb-2 pl-[2.125rem] pr-1.5">
                  {task.steps.map((step, number) => (
                    <Step key={number} step={step} number={number + 1} />
                  ))}
                </ol>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
