// The words a questionnaire shows and sends, per language: a Form's `lang`
// picks one ("nb"), English otherwise.

export type Lang = "en" | "nb";

export interface DecisionText {
  readonly options: (count: number) => string;
  readonly criteria: (count: number) => string;
  readonly scores: (scale: number) => string;
  readonly resetWeights: string;
  readonly criterion: string;
  readonly weight: string;
  readonly weights: string;
  readonly weightedScore: string;
  readonly leads: string;
  readonly ranking: string;
  readonly prosAndCons: string;
  readonly showProsAndCons: string;
  readonly hideProsAndCons: string;
  readonly pro: string;
  readonly con: string;
  readonly weightOf: (name: string) => string;
  readonly lowerWeightOf: (name: string) => string;
  readonly raiseWeightOf: (name: string) => string;
  readonly and: string;
  readonly of: string;
  readonly tiedAt: string;
  readonly leadsWith: string;
  readonly aheadOf: string;
  readonly noOptions: string;
}

export interface BallotText {
  readonly send: string;
  readonly sent: string;
  readonly recommended: string;
  /**
   * The last line of a block's answers in a Send, before which block they
   * answer (core/ballot.ts `ballotMessage`): «<answerTo> <message>#<block>».
   */
  readonly answerTo: string;
  /** The pill beside the agent's pick. */
  readonly recommendedPill: string;
  readonly other: string;
  readonly otherPlaceholder: string;
  readonly optional: string;
  readonly steps: string;
  /** How a screen reader names a step of a Plan. */
  readonly stepLabel: (number: number, title: string) => string;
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
  /** A Select with nothing chosen, an option that is null, and lists with nothing in them. */
  readonly choose: string;
  readonly noOption: string;
  readonly noSteps: string;
  readonly nothingToDo: string;
  readonly nothingPicked: string;
  /** Why Send waits: an "Other" is empty, or the reply is not finished. */
  readonly writeOther: string;
  readonly stillWriting: string;
  /** Why Send stays off: a block of the reply could not be fetched. */
  readonly partMissing: string;
  /** A Decision's own words. */
  readonly decisionView: DecisionText;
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
    answerTo: "Answer to form",
    recommendedPill: "Recommended",
    other: "Other",
    otherPlaceholder: "Write your answer, or ask about it",
    optional: "Optional",
    steps: "Steps you accept",
    stepLabel: (number, title) => `Step ${number}: ${title}`,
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
    choose: "Choose…",
    noOption: "None",
    noSteps: "No steps in this plan yet.",
    nothingToDo: "Nothing to do.",
    nothingPicked: "Pick an answer to send",
    writeOther: "Write your answer under «Other» to send",
    stillWriting: "Send opens when the reply is finished",
    partMissing: "A part of this reply could not be loaded. Answer in the message field",
    decisionView: {
      options: (count) => `${count} ${count === 1 ? "option" : "options"}`,
      criteria: (count) => `${count} ${count === 1 ? "criterion" : "criteria"}`,
      scores: (scale) => `scores 0–${scale}`,
      resetWeights: "Reset weights",
      criterion: "Criterion",
      weight: "Weight",
      weights: "Weights",
      weightedScore: "Weighted score",
      leads: "Leads",
      ranking: "Ranking",
      prosAndCons: "Pros and cons",
      showProsAndCons: "Show pros and cons",
      hideProsAndCons: "Hide pros and cons",
      pro: "Pro",
      con: "Con",
      weightOf: (name) => `Weight of ${name}`,
      lowerWeightOf: (name) => `Lower weight of ${name}`,
      raiseWeightOf: (name) => `Raise weight of ${name}`,
      and: "and",
      of: "of",
      tiedAt: "are tied at",
      leadsWith: "leads with",
      aheadOf: "ahead of",
      noOptions: "No options to compare yet.",
    },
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
    answerTo: "Svar på skjema",
    recommendedPill: "Anbefalt",
    other: "Annet",
    otherPlaceholder: "Skriv et svar eller still et spørsmål",
    optional: "Valgfritt",
    steps: "Godkjente steg",
    stepLabel: (number, title) => `Steg ${number}: ${title}`,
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
    choose: "Velg…",
    noOption: "Ingen",
    noSteps: "Ingen steg i planen ennå.",
    nothingToDo: "Ingenting å gjøre.",
    nothingPicked: "Velg et svar for å sende",
    writeOther: "Skriv et svar under «Annet» for å sende",
    stillWriting: "«Send» blir aktiv når agenten har skrevet ferdig svaret",
    partMissing: "En del av svaret kunne ikke lastes. Svar i meldingsfeltet",
    decisionView: {
      options: (count) => `${count} ${count === 1 ? "alternativ" : "alternativer"}`,
      criteria: (count) => `${count} ${count === 1 ? "kriterium" : "kriterier"}`,
      scores: (scale) => `poeng 0–${scale}`,
      resetWeights: "Nullstill vekter",
      criterion: "Kriterium",
      weight: "Vekt",
      weights: "Vekter",
      weightedScore: "Vektet poengsum",
      leads: "Leder",
      ranking: "Rangering",
      prosAndCons: "Fordeler og ulemper",
      showProsAndCons: "Vis fordeler og ulemper",
      hideProsAndCons: "Skjul fordeler og ulemper",
      pro: "Fordel",
      con: "Ulempe",
      weightOf: (name) => `Vekt for ${name}`,
      lowerWeightOf: (name) => `Senk vekten for ${name}`,
      raiseWeightOf: (name) => `Øk vekten for ${name}`,
      and: "og",
      of: "av",
      tiedAt: "står likt på",
      leadsWith: "leder med",
      aheadOf: "foran",
      noOptions: "Ingen alternativer å sammenligne ennå.",
    },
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
