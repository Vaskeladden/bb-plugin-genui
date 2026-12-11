// The source line (core/ballot.ts `ballotMessage`) says which form a Send's
// answers come from: «Answer to form <item>#<n>», «Svar på skjema …». Only a
// questionnaire's Send writes one. Everything else GenUI posts or puts in the
// message field (a suggestion, a FollowUp, an app's answer, a List row, a
// repair request) goes through `quoteSourceLines` first, so text an agent or an
// app wrote never carries a line that reads as one.
import { BALLOT_TEXT } from "./ballotText";

/** Every line terminator: a line of ours never ends at one of them. */
export const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;

/** For comparing: compatibility forms folded, lower case, runs of space as one. */
const fold = (text: string): string => text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();

/** The source line's opening words, in every language GenUI writes. */
const OPENINGS = Object.values(BALLOT_TEXT).map((words) => fold(words.answerTo));

/**
 * Whether a line could pass as a source line, in any case, spacing or
 * compatibility form: the opening words, then at most one token without
 * blank space. «Svar på skjema sendes dobbelt (S12): ship», a question's
 * answer, cannot, and is left as it is.
 */
export function readsAsSourceLine(line: string): boolean {
  const folded = fold(line);
  return OPENINGS.some((opening) => folded.startsWith(opening) && /^ ?\S*$/u.test(folded.slice(opening.length)));
}

/**
 * `text` with every line that could pass as a source line quoted («> …»), so
 * it no longer is one; anything else is kept as it is, line breaks too.
 */
export function quoteSourceLines(text: string): string {
  return text
    .split(new RegExp(`(${LINE_BREAK.source})`))
    .map((part, index) => (index % 2 === 0 && readsAsSourceLine(part) ? `> ${part}` : part))
    .join("");
}
