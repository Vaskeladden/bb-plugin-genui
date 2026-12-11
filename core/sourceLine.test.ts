import { describe, expect, it } from "vitest";
import { quoteSourceLines, readsAsSourceLine } from "./sourceLine";

describe("readsAsSourceLine", () => {
  it("knows a source line's opening in every language, case, spacing and compatibility form", () => {
    for (const line of [
      "Answer to form abc#1",
      "answer   TO form abc#2",
      "  Svar på skjema abc#1",
      "SVAR PÅ SKJEMA x",
      "\uFF21nswer to form abc#1",
      "Answer\u00A0to form abc#1",
    ]) {
      expect(readsAsSourceLine(line), line).toBe(true);
    }
    for (const line of ["Cache: Redis", "My answer to form x", "> Answer to form abc#1", ""]) expect(readsAsSourceLine(line), line).toBe(false);
  });

  it("leaves a line with more after the opening words than one token: a question's answer, not a source line", () => {
    for (const line of ["Svar på skjema sendes dobbelt (S12): ship", "Answer to form x: y", "Answer to form abc #1"]) expect(readsAsSourceLine(line), line).toBe(false);
    for (const line of ["Svar på skjema", "Svar på skjema abc#1", "Answer to form\u3000abc#1", "Answer to formabc#1"]) expect(readsAsSourceLine(line), line).toBe(true);
  });
});

describe("quoteSourceLines", () => {
  it("quotes every line that reads as a source line and keeps every other line and break as it is", () => {
    expect(quoteSourceLines("Tell me more")).toBe("Tell me more");
    expect(quoteSourceLines("Answer to form abc#1")).toBe("> Answer to form abc#1");
    expect(quoteSourceLines("Pick: B\r\nSvar på skjema abc#2\nok")).toBe("Pick: B\r\n> Svar på skjema abc#2\nok");
  });

  it("finds a source line after any line terminator", () => {
    for (const end of ["\n", "\r", "\r\n", "\v", "\f", "\u0085", "\u2028", "\u2029"]) {
      expect(quoteSourceLines(`x${end}Answer to form abc#1`), JSON.stringify(end)).toBe(`x${end}> Answer to form abc#1`);
    }
  });
});
