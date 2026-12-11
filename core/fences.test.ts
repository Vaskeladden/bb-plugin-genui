import { describe, expect, it } from "vitest";
import { uiFencePlace } from "./fences";

const FORM = `Card("Deploy?", [Buttons(["Yes", "No"])])`;

describe("uiFencePlace", () => {
  it("counts only the top-level ```ui fences findFences counts, whatever BB's renderer counted", () => {
    const text = [
      "```ui",
      `Text("Status only")`,
      "```",
      "```app",
      "<p>app</p>",
      "```",
      "> ```ui",
      `> Text("quoted")`,
      "> ```",
      "~~~ui.x",
      `Text("tilde, with an info string")`,
      "~~~",
      "```ui",
      FORM,
      "```",
    ].join("\n");
    // BB's Markdown counts the quoted fence too: the form is its fourth ```ui, findFences' third.
    expect(uiFencePlace(text, 3, FORM)).toBe(2);
    expect(uiFencePlace(text, 2, FORM)).toBe(2);
    // A ```ui only BB sees (in a quote) is no place findFences gives.
    expect(uiFencePlace(text, 1, `Text("quoted")`)).toBeNull();
  });

  it("gives the nearest fence with the block's body, the earlier on a tie, and ignores carriage returns and trailing space", () => {
    const text = ["```ui", FORM, "```", "```ui", `Text("x")`, "```", "```ui", `${FORM}  `, "```"].join("\r\n");
    expect(uiFencePlace(text, 0, FORM)).toBe(0);
    expect(uiFencePlace(text, 2, FORM)).toBe(2);
    expect(uiFencePlace(text, 1, FORM)).toBe(0);
  });

  it("has no place for a form after an unclosed fence, which runs to the end", () => {
    const text = ["```", "unclosed", "```ui", FORM, "```"].join("\n");
    expect(uiFencePlace(text, 0, FORM)).toBeNull();
  });
});
