/** The realtime channel a board publish is announced on; its payload is `{ threadId, id, kind }` (core/board.ts, boardSignal). */
export const BOARD_CHANNEL = "board";
/**
 * Announced when a background copy for a thread starts or ends, or the thread's board goes out of
 * date or back up to date (copies.ts); its payload is `{ threadId }`. The tab then reads `board_get`
 * again for its `copy` and `behind`; it never starts a copy for it.
 */
export const BOARD_COPY_CHANNEL = "board-copy";
/** A copy that never ended (its agent died, bb restarted) stops counting as running after this long. */
export const COPY_STALE_MS = 30 * 60_000;
