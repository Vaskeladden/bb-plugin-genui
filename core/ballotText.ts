// The words a questionnaire shows and sends, per language: a Form's `lang`
// picks one ("nb"), English otherwise.

export type Lang = "en" | "nb";

export interface BallotText {
  readonly send: string;
  readonly sent: string;
  readonly recommended: string;
  /** The pill beside the agent's pick. */
  readonly recommendedPill: string;
  readonly other: string;
  readonly otherPlaceholder: string;
  readonly optional: string;
  readonly steps: string;
  readonly doThis: string;
  readonly done: string;
  readonly notDone: string;
  readonly skipping: string;
  readonly none: string;
  readonly empty: string;
  readonly yes: string;
  readonly no: string;
  readonly choice: string;
  readonly decision: string;
  readonly weights: string;
  readonly copyCommand: string;
  readonly nothingPicked: string;
  readonly risk: { readonly low: string; readonly medium: string; readonly high: string };
  readonly inTotal: string;
  readonly unsized: string;
  readonly mixedEstimates: string;
  readonly highRisk: string;
}

export const BALLOT_TEXT: Record<Lang, BallotText> = {
  en: {
    send: "Send",
    sent: "Sent",
    recommended: "recommended",
    recommendedPill: "Recommended",
    other: "Other",
    otherPlaceholder: "Write your answer, or ask about it",
    optional: "Optional",
    steps: "Steps you accept",
    doThis: "Do this",
    done: "done",
    notDone: "not done",
    skipping: "skipping",
    none: "none",
    empty: "empty",
    yes: "Yes",
    no: "No",
    choice: "Choice",
    decision: "Decision",
    weights: "weights",
    copyCommand: "Copy command",
    nothingPicked: "Pick an answer to send",
    risk: { low: "Low risk", medium: "Medium risk", high: "High risk" },
    inTotal: "in total",
    unsized: "unsized",
    mixedEstimates: "estimates mix points and time",
    highRisk: "high risk",
  },
  nb: {
    send: "Send",
    sent: "Sendt",
    recommended: "anbefalt",
    recommendedPill: "Anbefalt",
    other: "Annet",
    otherPlaceholder: "Skriv svaret ditt, eller spør om noe",
    optional: "Valgfritt",
    steps: "Steg du godtar",
    doThis: "Gjør dette",
    done: "gjort",
    notDone: "ikke gjort",
    skipping: "hopper over",
    none: "ingen",
    empty: "tomt",
    yes: "Ja",
    no: "Nei",
    choice: "Valg",
    decision: "Beslutning",
    weights: "vekter",
    copyCommand: "Kopier kommandoen",
    nothingPicked: "Velg et svar for å sende",
    risk: { low: "Lav risiko", medium: "Middels risiko", high: "Høy risiko" },
    inTotal: "totalt",
    unsized: "uten estimat",
    mixedEstimates: "estimatene blander poeng og tid",
    highRisk: "med høy risiko",
  },
};

export function ballotText(lang: unknown): BallotText {
  return lang === "nb" ? BALLOT_TEXT.nb : BALLOT_TEXT.en;
}
