// What a thread's last turns did, for the status board (copies.ts): whether
// they moved the work, so the board is out of date; brought the board up to
// date themselves; or did nothing worth a board update. Read from the turns'
// events only, so no model is asked: a background copy re-reads the whole
// conversation, which costs far more than a page of events.
//
// The rule is careful one way: a turn is «empty» only when it plainly did
// nothing, and anything it can't tell counts as work. Empty is a turn with no
// reply that only reported its state, or a turn every message of which is a
// wake-up known to carry no news (a child thread that ended without output)
// whose agent only read and said a line. Most wake-ups carry news («All three
// PRs merged»), so they count as work, as does every message a person sent.

/** An event as bb lists it; only these fields are read. */
export interface TurnEvent {
  readonly seq: number;
  readonly type: string;
  readonly scope?: unknown;
  readonly data: unknown;
}

/** The event types `turnsWork` reads; ask bb for these only. */
export const TURN_EVENTS = ["client/turn/requested", "turn/input/accepted", "turn/started", "item/completed", "turn/completed"] as const;

/** What turns did for the board: `work` puts it out of date, `board` brought it up to date, `empty` changes nothing. */
export type TurnsWork = "work" | "board" | "empty";

/** Items that never count as work: thinking, reading, compaction. */
const QUIET_ITEMS = new Set(["reasoning", "contextCompaction", "fileRead"]);
/** Tools that only report or wait: the thread's state, a pull request's checks, a snooze. */
const QUIET_TOOLS = new Set(["thread_state", "pr_status", "wait_for_ci", "wait_for_run", "snooze_thread", "unsnooze_thread", "agent_traces"]);
/** The tool that publishes the board, and how its result starts when it stored a version (server.ts, publishBoard). */
const BOARD_TOOL = "show_board";
const BOARD_STORED = "On the status board as version ";
/** The same publish from the shell: `bb genui show-board <file>`, which prints that result. */
const BOARD_COMMAND = /(?:^|[^\w-])genui\s+show-board(?=$|[^\w-])/;

/**
 * A shell command that published this thread's own board and did nothing else that changes things
 * (writing the board's file aside). One naming a thread (`--thread`) may have published another's.
 */
function boardCommand(item: Item): boolean {
  if (item.type !== "commandExecution" || typeof item.command !== "string" || typeof item.output !== "string") return false;
  const match = BOARD_COMMAND.exec(item.command);
  if (match === null || !item.output.includes(BOARD_STORED) || /--thread\b/.test(item.command)) return false;
  // Nothing runs after the publish (output redirects aside), and nothing before it changes anything.
  const after = item.command
    .slice(match.index + match[0].length)
    .replace(/'[^']*'|"(?:[^"\\$`]|\\.)*"/g, "''")
    .replace(/\d?>&\d|\d?>\s*\/dev\/null/g, "");
  return !/[;&|\n`]|\$\(/.test(after) && !WRITE_WORDS.test(item.command.slice(0, match.index));
}
/** A no-news wake-up whose replies are longer than this said something worth a board update. */
export const EMPTY_REPLY_MAX = 600;
/** Wake-ups that carry no news: bb's note that a child thread ended without output. */
const NO_NEWS_INPUTS = [/^\[bb system\]\s*@thread:thr_[a-z0-9]+ completed:\s*No final output was recorded\.?\s*$/];
/**
 * Words of a command that change something or run code: a command with none of them, and no
 * redirect into a file, only reads. Whole words, any case.
 */
const WRITE_WORDS =
  /(?:^|[^\w-])(?:push|merge|commit|spawn|tell|send|delete|rm|rmdir|mv|cp|apply|deploy|install|close|create|update|edit|write|reload|build|archive|tee|patch|reset|checkout|switch|rebase|cherry-pick|restore|stash|tag|release|approve|comment|review|kill|touch|mkdir|ln|chmod|curl|wget|npm|npx|pnpm|yarn|python|python3|node|bash|sh|zsh|eval|exec|xargs|perl|awk|ssh|scp|rsync|psql|sqlite3|make|docker|kubectl|terraform)(?=$|[^\w-])/i;
/** A redirect into a file; `>/dev/null`, `2>/dev/null` and `2>&1` are not. */
const FILE_REDIRECT = />(?!\s*&\d|\s*\/dev\/null)/;
/** `sed` that edits a file in place; `sed -n` only prints. */
const SED_IN_PLACE = /(?:^|[^\w-])sed(?:\s[^|;&]*)?\s(?:-[a-zA-Z]*i|--in-place)/;

/** Whether a shell command only reads, by its words; anything unclear counts as a change. */
export function readOnlyCommand(command: unknown): boolean {
  if (typeof command !== "string") return false;
  return !WRITE_WORDS.test(command) && !FILE_REDIRECT.test(command) && !SED_IN_PLACE.test(command);
}

interface Item {
  readonly type: string;
  readonly tool: string | null;
  readonly command: unknown;
  readonly text: string;
  /** For a tool call: whether it ran to the end and what it answered. */
  readonly status: unknown;
  readonly result: unknown;
  /** For a command: what it printed. */
  readonly output: unknown;
}

interface Turn {
  readonly id: string | null;
  /** The text of each message the turn took in; null for one that wasn't found. */
  readonly inputs: (string | null)[];
  readonly items: Item[];
}

const record = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {});
const turnIdOf = (event: TurnEvent): string | null => {
  const scope = record(event.scope);
  return scope.kind === "turn" && typeof scope.turnId === "string" ? scope.turnId : null;
};

function itemOf(data: unknown): Item | null {
  const item = record(record(data).item);
  if (typeof item.type !== "string") return null;
  return {
    type: item.type,
    tool: typeof item.tool === "string" ? item.tool : null,
    command: item.command,
    text: typeof item.text === "string" ? item.text : "",
    status: item.status,
    result: item.result,
    output: item.aggregatedOutput,
  };
}

/** A message's text as the agent got it; only text parts count. */
function inputText(data: unknown): string {
  const input = record(data).input;
  if (!Array.isArray(input)) return "";
  return input.map((part) => (record(part).type === "text" && typeof record(part).text === "string" ? (record(part).text as string) : "")).join("\n");
}

/** Splits events (any order) into turns, oldest first; items of no turn are dropped. */
function turnsOf(events: readonly TurnEvent[]): Turn[] {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const requests = new Map<string, string>();
  for (const event of sorted) {
    const requestId = record(event.data).requestId;
    if (event.type === "client/turn/requested" && typeof requestId === "string") requests.set(requestId, inputText(event.data));
  }
  const turns: Turn[] = [];
  const byId = new Map<string, Turn>();
  let current: Turn | null = null;
  for (const event of sorted) {
    if (event.type === "turn/started") {
      current = { id: turnIdOf(event), inputs: [], items: [] };
      turns.push(current);
      if (current.id !== null) byId.set(current.id, current);
      continue;
    }
    if (event.type === "turn/input/accepted") {
      const turn = byId.get(turnIdOf(event) ?? "") ?? current;
      const requestId = record(event.data).clientRequestId;
      turn?.inputs.push(typeof requestId === "string" ? (requests.get(requestId) ?? null) : null);
      continue;
    }
    if (event.type !== "item/completed") continue;
    const turn = byId.get(turnIdOf(event) ?? "") ?? current;
    const item = itemOf(event.data);
    if (turn !== null && item !== null) turn.items.push(item);
  }
  return turns;
}

const quiet = (item: Item): boolean => QUIET_ITEMS.has(item.type) || (item.type === "toolCall" && item.tool !== null && QUIET_TOOLS.has(item.tool));
const noNews = (input: string | null): boolean => input !== null && NO_NEWS_INPUTS.some((pattern) => pattern.test(input.trim()));

/** What one turn did for the board. */
function turnWork(turn: Turn): TurnsWork {
  let lastBoard = -1;
  // A show_board that stored a version; one whose check failed stored nothing.
  turn.items.forEach((item, index) => {
    if (item.type === "toolCall" && item.tool === BOARD_TOOL && item.status === "completed" && typeof item.result === "string" && item.result.startsWith(BOARD_STORED)) lastBoard = index;
    if (boardCommand(item)) lastBoard = index;
  });
  // The agent published the board and did nothing after it but report.
  if (lastBoard >= 0 && turn.items.slice(lastBoard + 1).every((item) => quiet(item) || item.type === "agentMessage")) return "board";
  const replies = turn.items.filter((item) => item.type === "agentMessage");
  const actions = turn.items.filter((item) => item.type !== "agentMessage" && !quiet(item));
  // No reply, nothing done but reporting its state.
  if (actions.length === 0 && replies.every((reply) => reply.text.trim() === "")) return "empty";
  // A wake-up with no news, which the agent only read about and answered in a line.
  if (turn.inputs.length === 0 || !turn.inputs.every(noNews)) return "work";
  if (!actions.every((item) => item.type === "commandExecution" && readOnlyCommand(item.command))) return "work";
  return replies.reduce((length, reply) => length + reply.text.length, 0) <= EMPTY_REPLY_MAX ? "empty" : "work";
}

/**
 * What the turns started after `afterSeq` did for the board, the newest that did something
 * deciding: `board` when the agent last brought the board up to date itself, `work` when a turn
 * moved the work after that, `empty` when none did either. No turn at all is `empty`.
 */
export function turnsWork(events: readonly TurnEvent[], afterSeq = -1): TurnsWork {
  const started = new Map(events.filter((event) => event.type === "turn/started").map((event) => [turnIdOf(event), event.seq]));
  const turns = turnsOf(events).filter((turn) => (started.get(turn.id) ?? Number.POSITIVE_INFINITY) > afterSeq);
  for (const turn of turns.reverse()) {
    const work = turnWork(turn);
    if (work !== "empty") return work;
  }
  return "empty";
}
