// Fenced code blocks in markdown text: the one place a reply or a board
// document is split into its ```ui and ```app blocks and the prose around them.

export interface Fence {
  /** Line indexes of the opening and closing fence lines. */
  open: number;
  close: number;
  language: string;
  body: string;
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_-]*)/;

/** Top-level fenced blocks, matching CommonMark's closing rule (same character, at least as long). */
export function findFences(lines: readonly string[]): Fence[] {
  const fences: Fence[] = [];
  for (let index = 0; index < lines.length; index++) {
    const open = FENCE_OPEN.exec(lines[index] ?? "");
    if (open === null) continue;
    const marker = open[1] ?? "```";
    const closing = new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`);
    let close = index + 1;
    while (close < lines.length && !closing.test(lines[close] ?? "")) close++;
    fences.push({
      open: index,
      close,
      language: (open[2] ?? "").toLowerCase(),
      body: lines.slice(index + 1, close).join("\n"),
    });
    index = close;
  }
  return fences;
}

/** The `::ui{id="…"}` directive of the retired show_ui tool, on a line of its own. */
const STORED_UI = /^ {0,3}::ui\{id="([a-z0-9]{10})"\}\s*$/;

/** The stored UIs a reply shows, in order; a directive quoted in a fence shows none. */
export function storedUiIds(text: string): string[] {
  const lines = text.split("\n");
  const fences = findFences(lines);
  return lines.flatMap((line, index) => {
    const id = STORED_UI.exec(line)?.[1];
    return id === undefined || fences.some((fence) => index > fence.open && index <= fence.close) ? [] : [id];
  });
}

/** A fence body as compared: no carriage returns, no trailing blank space. */
const sameBody = (body: string): string => body.replace(/\r/g, "").replace(/\s+$/, "");

/**
 * Where a ```ui block BB rendered stands among the message text's ```ui
 * fences as `findFences` finds them (from 0): the numbering every block of a
 * message is named by, also on a board, in Your next move and in a copy's
 * report. `rendered` is BB's renderer `index`, which counts the fences BB's
 * Markdown sees (one in a quote or a list too), and `code` the block's body.
 * The fence with that body at the same place, else the nearest one with it;
 * null when no fence findFences counts has it (a ```ui in a quote).
 */
export function uiFencePlace(text: string, rendered: number, code: string): number | null {
  const body = sameBody(code);
  const places = findFences(text.split("\n"))
    .filter((fence) => fence.language === "ui")
    .flatMap((fence, place) => (sameBody(fence.body) === body ? [place] : []));
  if (places.length === 0) return null;
  return places.reduce((best, place) => (Math.abs(place - rendered) < Math.abs(best - rendered) ? place : best));
}
