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

/** A block's code as compared: no carriage returns, no blank space at the end. */
const sameCode = (code: string): string => code.replace(/\r/g, "").replace(/\s+$/, "");

/** One ```ui block BB's Markdown renders, in reading order. */
export interface RenderedUi {
  /** Its code as BB hands it over: container markers and the opening fence's indent taken off each line. */
  readonly code: string;
  /** Its place among the ```ui fences `findFences` counts (from 0); null for one it does not count (in a quote or a list item). */
  readonly place: number | null;
}

/** Blockquote markers, then list markers and indentation, before a fence's opening marker. */
const QUOTE = /^[ \t]{0,3}>[ \t]?/;
const RENDERED_OPEN = /^((?:[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+)*[ \t]*)(`{3,}|~{3,})[ \t]*([A-Za-z0-9_-]*)/;

/** `line` without `depth` blockquote markers; null when it has fewer (the quote ended). */
function unquote(line: string, depth: number): string | null {
  let rest = line;
  for (let level = 0; level < depth; level++) {
    const marker = QUOTE.exec(rest);
    if (marker === null) return null;
    rest = rest.slice(marker[0].length);
  }
  return rest;
}

/**
 * The ```ui blocks BB renders in `text`, as its renderer `index` counts them:
 * also those in a blockquote or a list item, which `findFences` does not
 * count. An approximation of CommonMark's containers, used only to match a
 * rendered block with its `findFences` place (`uiFencePlace`) and back.
 */
export function renderedUiFences(text: string): RenderedUi[] {
  const lines = text.split("\n");
  const places = new Map(
    findFences(lines)
      .filter((fence) => fence.language === "ui")
      .map((fence, place) => [fence.open, place]),
  );
  const found: RenderedUi[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    let depth = 0;
    let rest = line;
    for (let marker = QUOTE.exec(rest); marker !== null; marker = QUOTE.exec(rest)) {
      depth++;
      rest = rest.slice(marker[0].length);
    }
    const open = RENDERED_OPEN.exec(rest);
    if (open === null) continue;
    const indent = open[1]!.length;
    const marker = open[2]!;
    const closing = new RegExp(`^[ \\t]*${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`);
    const body: string[] = [];
    let close = index + 1;
    for (; close < lines.length; close++) {
      const inside = unquote(lines[close] ?? "", depth);
      // The quote ended: so did the fence, and the line is read again.
      if (inside === null) {
        close--;
        break;
      }
      if (closing.test(inside)) break;
      body.push(inside.replace(new RegExp(`^ {0,${indent}}`), ""));
    }
    if ((open[3] ?? "").toLowerCase() === "ui") found.push({ code: body.join("\n"), place: depth === 0 ? (places.get(index) ?? null) : null });
    index = close;
  }
  return found;
}

/**
 * Where a ```ui block BB rendered stands among the message text's ```ui
 * fences as `findFences` counts them (from 0): the number every block of a
 * message is named by, also on a board, in Your next move and in a copy's
 * report. `rendered` is BB's renderer `index`, `code` the block's code. The
 * rendered block at that index when its code matches, else the nearest one
 * with that code (the earlier on a tie); its place, or null when findFences
 * does not count it (a ```ui in a quote or a list item takes no number) or
 * no block of the text has that code.
 */
export function uiFencePlace(text: string, rendered: number, code: string): number | null {
  const want = sameCode(code);
  const blocks = renderedUiFences(text);
  const matches = blocks.flatMap((block, at) => (sameCode(block.code) === want ? [at] : []));
  if (matches.length === 0) return null;
  const nearest = matches.reduce((best, at) => (Math.abs(at - rendered) < Math.abs(best - rendered) ? at : best));
  return blocks[nearest]!.place;
}

/** Whether `text` renders a ```ui block with `code`: the reply text read holds the block. */
export function rendersUi(text: string, code: string): boolean {
  const want = sameCode(code);
  return renderedUiFences(text).some((block) => sameCode(block.code) === want);
}

/** BB's renderer index of the ```ui fence `findFences` counts at `place`; `place` itself when the scan does not find it. */
export function renderedIndex(text: string, place: number): number {
  const at = renderedUiFences(text).findIndex((block) => block.place === place);
  return at === -1 ? place : at;
}
