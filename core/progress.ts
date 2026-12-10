// The ```progress block a status report holds: one milestone per line, such
// as "[██████░░░░] Milestone B   60%  ← here", and a line about a child thread
// ends with that child's id in braces ("{thr_abc123}"). vaskeladden-bb draws it in
// the chat with a code-fence renderer; the Status board's Markdown does not
// use other plugins' renderers (bb 0.50), so the board reads the block here
// and ui/ProgressBars.tsx draws the same bars. Keep the reading in step with
// vaskeladden-bb's lib/flow/progress-fence.ts.

/** The fence language a status report's Progress block uses. */
export const PROGRESS_LANGUAGE = "progress";

const THREAD_TAG = /\s*\{(thr_[A-Za-z0-9_-]+)\}/g;
const BAR_LINE = /^\s*\[([█▓▒░]+)\]\s+(.+?)\s*$/;
const NEEDS_YOU = /\bneeds? (?:you|me)\b|\byour (?:turn|answer|call)\b/i;
const BY_ITSELF = /\b(?:by itself|on its own|auto(?:matic(?:ally)?)?|by themselves|on their own)\b/i;
/** The raised hand a "needs you" line starts with; the view draws its own. */
const RAISED_HAND = /^\s*✋️?\s*/u;

/** Finished, moving, happening without the reader, waiting for the reader, stuck, or not begun. */
export type ProgressTone = "done" | "doing" | "auto" | "you" | "waiting" | "todo";

export type ProgressRow =
  | {
      readonly kind: "bar";
      readonly label: string;
      /** The words after the label: "done", "60%", "waiting", … */
      readonly status: string;
      readonly percent: number;
      readonly tone: ProgressTone;
      /** The agent marked this milestone "← here". */
      readonly here: boolean;
      /** The child threads the line is about, from its "{thr_…}" tags. */
      readonly threadIds: readonly string[];
    }
  | { readonly kind: "text"; readonly text: string; readonly threadIds: readonly string[] };

function toneOf(percent: number, status: string): ProgressTone {
  if (percent >= 100 || /\bdone\b/i.test(status)) return "done";
  if (NEEDS_YOU.test(status)) return "you";
  if (BY_ITSELF.test(status)) return "auto";
  if (/\b(?:wait\w*|block\w*|stuck|paused|asleep)\b/i.test(status)) return "waiting";
  return percent > 0 ? "doing" : "todo";
}

/** One line of a Progress block, its "{thr_…}" tags taken out. */
export function parseProgressLine(raw: string): ProgressRow {
  const threadIds = Array.from(raw.matchAll(THREAD_TAG), (tag) => tag[1]!);
  const line = raw.replace(THREAD_TAG, "").trimEnd();
  const match = BAR_LINE.exec(line);
  if (match === null) return { kind: "text", text: line.trim(), threadIds };
  const bar = Array.from(match[1]!);
  const here = match[2]!.includes("←");
  const rest = match[2]!.replace(/\s*←.*$/, "");
  const percentText = /\b(\d{1,3}(?:\.\d+)?)%/.exec(rest);
  const percent = percentText
    ? Number(percentText[1])
    : /\bdone\b/i.test(rest)
      ? 100
      : (bar.filter((char) => char === "█").length / bar.length) * 100;
  // Columns are two or more spaces apart; without them, a trailing "60%" or "done" is the status.
  const columns = rest.split(/\s{2,}/);
  let label = columns[0]!;
  let status = columns.slice(1).join(" ");
  if (columns.length === 1) {
    const tail = /\s+(\d+(?:\.\d+)?%.*|done|by itself.*|needs? (?:you|me).*)$/i.exec(rest);
    if (tail) {
      label = rest.slice(0, tail.index);
      status = tail[1]!;
    }
  }
  const tone = toneOf(percent, status);
  if (tone === "you") label = label.replace(RAISED_HAND, "");
  return { kind: "bar", label: label.trim(), status: status.trim(), percent, tone, here, threadIds };
}

/** A Progress block's rows, blank lines left out. */
export function parseProgress(code: string): ProgressRow[] {
  return code
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map(parseProgressLine);
}

/** How much of the bar is filled: all of it for a step that runs by itself, none for one that waits for the reader. */
export function fillWidth(tone: ProgressTone, percent: number, working: boolean): number {
  if (!working && tone === "auto") return 100;
  if (!working && tone === "you") return 0;
  return Math.max(0, Math.min(100, percent));
}

/** What the bar says to a screen reader. */
export function barLabel(tone: ProgressTone, percent: number, working: boolean): string {
  if (!working && tone === "auto") return "happens by itself";
  if (!working && tone === "you") return "needs you";
  return `${Math.round(percent)}%`;
}
