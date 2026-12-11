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

/** A blockquote marker; a list item's marker with the spaces after it; a fence's opening marker after its indent. */
const QUOTE = /^[ \t]{0,3}>[ \t]?/;
const LIST_ITEM = /^ *(?:[-*+]|\d{1,9}[.)])(?: +|$)/;
const RENDERED_OPEN = /^( *)(`{3,}|~{3,})[ \t]*([A-Za-z0-9_-]*)/;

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
 * rendered block with its `findFences` place (`uiFencePlace`) and back: a
 * fence opens after quote markers and list markers, or indented by at most 3
 * spaces past its list item's content indent (past nothing outside a list).
 * A fence indented further (an indented example after a paragraph, indented
 * code) is no rendered block.
 */
export function renderedUiFences(text: string): RenderedUi[] {
  const lines = text.split("\n");
  const places = new Map(
    findFences(lines)
      .filter((fence) => fence.language === "ui")
      .map((fence, place) => [fence.open, place]),
  );
  const found: RenderedUi[] = [];
  /** The open list item's content indent, within quotes `listDepth` deep; null outside a list. */
  let item: number | null = null;
  let listDepth = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    let depth = 0;
    let rest = line;
    for (let marker = QUOTE.exec(rest); marker !== null; marker = QUOTE.exec(rest)) {
      depth++;
      rest = rest.slice(marker[0].length);
    }
    if (depth !== listDepth) [item, listDepth] = [null, depth];
    // A blank line leaves a list item open.
    if (rest.trim() === "") continue;
    // List markers start an item (or a nested one): its content starts after them.
    let markers = 0;
    for (let start = LIST_ITEM.exec(rest.slice(markers)); start !== null; start = LIST_ITEM.exec(rest.slice(markers))) markers += start[0].length;
    const lead = markers > 0 ? markers : (/^ */.exec(rest)?.[0].length ?? 0);
    if (markers > 0) item = markers;
    else if (item !== null && lead < item) item = null;
    const open = RENDERED_OPEN.exec(rest.slice(markers));
    if (open === null) continue;
    const own = open[1]!.length;
    const base = markers > 0 ? markers : (item ?? 0);
    // Indented past what its container allows: indented code or a paragraph's text, no fence.
    if (markers === 0 && (lead < base || lead - base > 3)) continue;
    const indent = markers + own;
    const marker = open[2]!;
    // Closed by the same character, at least as long, indented at most 3 spaces past its container (as findFences); a tab is no such indent.
    const closing = new RegExp(`^ {0,${base + 3}}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`);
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
