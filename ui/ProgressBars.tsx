// A status board's ```progress block as the chat draws it (vaskeladden-bb): a real
// bar, label and status per milestone, coloured by state. "By itself" breathes
// in calm blue, "needs you" is an amber outline with a raised hand, and a line
// whose child thread is working right now shimmers in rainbow colours. The
// look lives in app.css under .genui-progress.
import { useMemo, type ReactElement } from "react";
import { experimental_useSidebarThreads as useSidebarThreads } from "@get-bb/plugin-sdk/app";
import { barLabel, fillWidth, parseProgress } from "../core/progress";

const BUSY = new Set(["active", "starting", "stopping"]);

export function ProgressBars({ code }: { code: string }): ReactElement {
  const { threads } = useSidebarThreads();
  const rows = useMemo(() => parseProgress(code), [code]);
  const working = useMemo(() => new Set(threads.filter((thread) => BUSY.has(thread.status)).map((thread) => thread.id)), [threads]);
  return (
    <div className="genui-progress" data-testid="genui-progress">
      {rows.map((row, position) => {
        const active = row.threadIds.some((id) => working.has(id));
        if (row.kind === "text") {
          return (
            <div key={position} className="genui-progress-note" data-working={active || undefined}>
              {row.text}
            </div>
          );
        }
        return (
          <div
            key={position}
            className="genui-progress-row"
            data-tone={row.tone}
            data-here={row.here || undefined}
            data-working={active || undefined}
            title={active ? "A child thread is working on this now" : undefined}
          >
            <span className="genui-progress-bar" role="img" aria-label={barLabel(row.tone, row.percent, active)}>
              <span className="genui-progress-fill" style={{ width: `${fillWidth(row.tone, row.percent, active)}%` }} />
            </span>
            <span className="genui-progress-label">
              {row.tone === "you" && !active ? <span aria-hidden="true">✋ </span> : null}
              {row.label}
              {row.here ? <span className="genui-progress-here"> ← here</span> : null}
            </span>
            <span className="genui-progress-status">{active ? "working" : row.status}</span>
          </div>
        );
      })}
    </div>
  );
}
