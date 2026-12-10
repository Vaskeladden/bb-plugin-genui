/** What a stored `::ui` keeps its picks and answer under: the same in the reply and in Your next move. */
export const storedStateKey = (id: string, messageId: string): string => `bb.genui.state:${id}@${messageId}`;

/** How soon a stored `::ui` that could not be fetched is tried again, and how often it is by then said to be failing. */
export const STORED_RETRY_MS = 4_000;
export const STORED_QUICK_ATTEMPTS = 3;
export const STORED_SLOW_RETRY_MS = 30_000;

/** Reply → its stored UIs, as first met: the box meets them in reading order, and so do the directives mounting. */
const met = new Map<string, string[]>();

/** Past any reply's ```ui blocks, so a stored UI's answers are never numbered with theirs. */
const FIRST_STORED_INDEX = 1_000;

/** A stored UI's place among its reply's blocks (the `fence` of its answers): one each. */
export function storedIndex(messageId: string, id: string): number {
  let ids = met.get(messageId);
  if (ids === undefined) met.set(messageId, (ids = []));
  const at = ids.indexOf(id);
  return FIRST_STORED_INDEX + (at === -1 ? ids.push(id) - 1 : at);
}
