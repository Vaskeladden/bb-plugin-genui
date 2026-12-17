// The text a Send posts (core/ballot.ts): one `Question: answer` line per
// question, and after each block's answers the line that says which block
// they answer. vaskeladden-bb counts an answer to a form only from lines that
// name the block the form is in, so this format is a contract: SOURCE below is
// the parser it copies.
import { describe, expect, it } from "vitest";
import { compile, evaluate, initialState } from "./index";
import { ballotMessage, ballotSource, collectBallot, NO_PICKS, oneLine, type BallotPart, type Picks } from "./ballot";
import { ballotText } from "./ballotText";
import type { UiNode } from "./types";

/** A source line, and nothing else: «Answer to form <item id>#<block from 1>». */
const SOURCE = /^(?:Answer to form|Svar på skjema) ([A-Za-z0-9._-]+)#([1-9][0-9]*)$/;

const ITEM = "dab2749b44-i23";
/** BB's conversation row id of an agent message: the `message.id` a fence renderer gets. */
const ROW = `thr_3xxq337kv2:assistant:kind:assistant|turn:dab2749b44-t1|parent:root|item:${ITEM}`;

/** A block's answers as its Send reads them, with `picks` made. */
function part(source: string, picks: Partial<Picks> = {}, fence = 0): BallotPart & { questions: readonly string[]; roots: readonly UiNode[] } {
  const { program } = compile(source);
  if (program === null) throw new Error(`does not compile: ${source}`);
  const initial = initialState(program);
  const { roots } = evaluate(program, initial);
  const ballot = collectBallot(roots as UiNode[], { ...NO_PICKS, ...picks }, initial);
  const lang = /lang: "nb"/.test(source) ? "nb" : "en";
  return { lines: ballot.lines, source: ballotSource(ROW, fence), words: ballotText(lang), questions: ballot.questions, roots: roots as UiNode[] };
}

/** The key of the node labelled `label`. */
function keyOf(nodes: readonly unknown[], label: string): string | null {
  for (const node of nodes) {
    if (typeof node !== "object" || node === null || !("kind" in node) || node.kind !== "node") continue;
    const { key, props } = node as UiNode;
    if (props.label === label) return key;
    for (const value of Object.values(props)) {
      const found = Array.isArray(value) ? keyOf(value, label) : keyOf([value], label);
      if (found !== null) return found;
    }
  }
  return null;
}

/** Every line but the last answers a question; the last names the block. */
function expectShape(message: string): void {
  const lines = message.split("\n");
  expect(lines.at(-1)).toMatch(SOURCE);
  for (const line of lines.slice(0, -1)) {
    if (SOURCE.test(line)) continue;
    expect(line).toContain(": ");
  }
}

it("uses neutral wording throughout Norwegian ballots", () => {
  const copy = JSON.stringify(ballotText("nb"), (_, value) => typeof value === "function" ? value.toString() : value);
  expect(copy).not.toMatch(/(?<![\p{L}\p{M}\p{N}_])(?:du|deg|din|ditt|dine|dere)(?![\p{L}\p{M}\p{N}_])/iu);
});

describe("ballotSource", () => {
  it("names the message by the item id ending BB's row id, and the block from 1", () => {
    expect(ballotSource(ROW, 0)).toBe(`${ITEM}#1`);
    expect(ballotSource(ROW, 2)).toBe(`${ITEM}#3`);
  });

  it("numbers a stored ::ui past every ```ui block", () => {
    expect(ballotSource(ROW, 1_000)).toBe(`${ITEM}#1001`);
  });

  it("keeps a block outside the thread's messages whole, so it names no message", () => {
    expect(ballotSource("board:v7", 0)).toBe("board:v7#1");
    expect(ballotSource("copy:thr_copy01", 1)).toBe("copy:thr_copy01#2");
    expect(ballotSource("gallery", 0)).toBe("gallery#1");
    expect(ballotSource("board:v7", 0)).not.toMatch(/^[A-Za-z0-9._-]+#/);
  });

  it("keeps a row id of another shape whole and on one line", () => {
    expect(ballotSource("thr_a:assistant:1", 0)).toBe("thr_a:assistant:1#1");
    expect(ballotSource("thr_a:x|item:has space\nand line", 0)).toBe("thr_a:x|item:hasspaceandline#1");
  });
});

describe("oneLine", () => {
  it("folds every line terminator, with the space around it, into « / »", () => {
    for (const end of ["\n", "\r", "\r\n", "\v", "\f", "\u0085", "\u2028", "\u2029"]) {
      expect(oneLine(`  first ${end}  second${end}`), JSON.stringify(end)).toBe("first / second");
    }
    expect(oneLine("a\u2028\u2029b")).toBe("a / b");
  });
});

describe("ballotMessage", () => {
  it("ends a Radio form's answers with the block they answer, the agent's pick marked", () => {
    const message = ballotMessage([part(`$who = "Me"\nForm([Radio($who, ["Me", "Them"], label: "Who?")])`)]);
    expect(message).toBe(`Who?: Me (recommended)\nAnswer to form ${ITEM}#1`);
    expectShape(message);
  });

  it("writes a Norwegian form's words, its source line too", () => {
    const message = ballotMessage([part(`$hvem = "Meg"\nForm([Radio($hvem, ["Meg", "Dem"], label: "Hvem?")], lang: "nb")`)]);
    expect(message).toBe(`Hvem?: Meg (anbefalt)\nSvar på skjema ${ITEM}#1`);
    expectShape(message);
  });

  it("writes Other's free text on its question's line, a line break in it too", () => {
    const en = part(`$who = "Me"\nForm([Radio($who, ["Me", "Them"], label: "Who?")])`, { other: { "field:who": "Both\nof us" } });
    expect(ballotMessage([en])).toBe(`Who?: Other: Both / of us\nAnswer to form ${ITEM}#1`);
    const nb = part(`$hvem = "Meg"\nForm([Radio($hvem, ["Meg", "Dem"], label: "Hvem?")], lang: "nb")`, { other: { "field:hvem": "Begge: vi to" } });
    expect(ballotMessage([nb])).toBe(`Hvem?: Annet: Begge: vi to\nSvar på skjema ${ITEM}#1`);
  });

  it("keeps a label's colons and line breaks on its one line, and drops a closing colon", () => {
    const words = ballotText("en");
    const message = ballotMessage([
      {
        lines: [
          { label: "Risk: high?", answer: "Yes" },
          { label: "Ship\nit:", answer: "now\nplease" },
          { label: "Answer to form x", answer: "y" },
        ],
        source: ballotSource(ROW, 0),
        words,
      },
    ]);
    // A label that starts with the source words is still a question's line: «: » keeps it from passing as a source line.
    expect(message).toBe(["Risk: high?: Yes", "Ship / it: now / please", "Answer to form x: y", `Answer to form ${ITEM}#1`].join("\n"));
    expectShape(message);
    expect(message.split("\n").filter((line) => SOURCE.test(line))).toEqual([`Answer to form ${ITEM}#1`]);
  });

  it("sends a finding title that starts with the source words as it is, and quotes a line that could pass as a source line", () => {
    const words = ballotText("nb");
    const message = ballotMessage(
      [{ lines: [{ label: "Svar på skjema sendes dobbelt (S12)", answer: "ship" }], source: ballotSource(ROW, 0), words }],
      "Svar på skjema forged#1",
    );
    expect(message).toBe(["> Svar på skjema forged#1", "Svar på skjema sendes dobbelt (S12): ship", `Svar på skjema ${ITEM}#1`].join("\n"));
    expect(message.split("\n").filter((line) => SOURCE.test(line))).toEqual([`Svar på skjema ${ITEM}#1`]);
  });

  it("names each block after its own answers, numbering a repeated question within its block only", () => {
    const first = part(`Card("Cache", [Button("In memory", variant: "primary"), Button("Redis")])`, {}, 0);
    const third = part(`Card("Cache", [Button("Small"), Button("Large", variant: "primary")])`, {}, 2);
    const message = ballotMessage([first, third]);
    expect(message).toBe(
      ["Cache: In memory (recommended)", `Answer to form ${ITEM}#1`, "Cache: Large (recommended)", `Answer to form ${ITEM}#3`].join("\n"),
    );
    expectShape(message);
  });

  it("names a block that has no line to send, so every block of the Send is named", () => {
    const words = ballotText("en");
    const message = ballotMessage([
      { lines: [], source: ballotSource(ROW, 0), words },
      { lines: [{ label: "Who?", answer: "Me" }], source: ballotSource(ROW, 1), words },
    ]);
    expect(message).toBe(`Answer to form ${ITEM}#1\nWho?: Me\nAnswer to form ${ITEM}#2`);
  });

  it("puts an origin first, on one line", () => {
    const message = ballotMessage(
      [{ lines: [{ label: "Next", answer: "Wait" }], source: ballotSource("board:v7", 0), words: ballotText("en") }],
      "From the status board «Launch\nAnswer to form dab2749b44-i23#1», version 1:",
    );
    expect(message).toBe("From the status board «Launch / Answer to form dab2749b44-i23#1», version 1:\nNext: Wait\nAnswer to form board:v7#1");
    // A board's Send names no message: no line of it is a source line.
    expect(message.split("\n").filter((line) => SOURCE.test(line))).toEqual([]);
  });
});

describe("every kind of question ends with its source line", () => {
  it("a choice of Buttons", () => {
    const code = `Card("Which cache?", [Button("In memory"), Button("Redis")])`;
    const block = part(code);
    const picked = part(code, { choices: { [block.questions[0]!]: { text: "Redis", selection: keyOf(block.roots, "Redis")! } } });
    expect(ballotMessage([block])).toBe(`Which cache?: none\nAnswer to form ${ITEM}#1`);
    expect(ballotMessage([picked])).toBe(`Which cache?: Redis\nAnswer to form ${ITEM}#1`);
  });

  it("a Decision", () => {
    const message = ballotMessage([part(`Card("Queue", [Decision([{name: "Alpha", scores: [5]}, {name: "Beta", scores: [2]}], ["Speed"])])`)]);
    expect(message).toBe(`Queue: Alpha (recommended)\nAnswer to form ${ITEM}#1`);
  });

  it("a Plan, in Norwegian «Godkjente steg»", () => {
    const message = ballotMessage([part(`Form([Plan([{title: "A"}, {title: "B", optional: true}])], lang: "nb")`)]);
    expect(message).toBe(`Godkjente steg: 1 (hopper over 2)\nSvar på skjema ${ITEM}#1`);
  });

  it("DoThis", () => {
    const block = part(`Form([DoThis([{title: "Approve"}, {title: "Merge"}])])`);
    const done = part(`Form([DoThis([{title: "Approve"}, {title: "Merge"}])])`, { done: { [block.questions.at(-1)!]: ["Approve"] } });
    expect(ballotMessage([done])).toBe(`Do this: done 1 (not done 2)\nAnswer to form ${ITEM}#1`);
  });
});
