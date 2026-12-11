import { describe, expect, it } from "vitest";
import { renderedIndex, rendersUi, uiFencePlace } from "./fences";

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

  it("compares a block in a list item without the indent BB's Markdown takes off", () => {
    const code = `Card("Deploy?", [\n  Buttons(["Yes", "No"])\n])`;
    const indented = (by: string) => code.split("\n").map((line) => by + line).join("\n");
    // Three spaces: findFences counts it, and BB hands over the code without them.
    const counted = ["1. Ship it?", `   \`\`\`ui`, indented("   "), "   ```"].join("\n");
    expect(uiFencePlace(counted, 0, code)).toBe(0);
    expect(rendersUi(counted, code)).toBe(true);
    // Four: BB renders it, findFences does not count it, and the reply's text holds it, so it is read once.
    const deeper = ["- Ship it?", "", `    \`\`\`ui`, indented("    "), "    ```"].join("\n");
    expect(uiFencePlace(deeper, 0, code)).toBeNull();
    expect(rendersUi(deeper, code)).toBe(true);
    // A body that keeps more indent than the fence's is not the same code.
    expect(rendersUi(["```ui", indented("  "), "```"].join("\n"), code)).toBe(false);
  });

  it("gives a quoted copy of the same block no number, and each counted copy its own", () => {
    const text = ["> ```ui", `> ${FORM}`, "> ```", "", "```ui", FORM, "```", "", "```ui", FORM, "```"].join("\n");
    expect([0, 1, 2].map((rendered) => uiFencePlace(text, rendered, FORM))).toEqual([null, 0, 1]);
    expect([0, 1].map((place) => renderedIndex(text, place))).toEqual([1, 2]);
  });

  it("ends a quoted fence where its quote ends, and reads the next line again", () => {
    const text = ["> ```ui", `> Text("open")`, "```ui", FORM, "```"].join("\n");
    expect(uiFencePlace(text, 1, FORM)).toBe(0);
  });

  it("renders no indented example: the real form is #1, the quoted copy takes no number", () => {
    const example = ["For example:", "", "    ```ui", `    ${FORM}`, "    ```"].join("\n");
    const afterParagraph = ["Like this:", "    ```ui", `    ${FORM}`, "    ```"].join("\n");
    const real = ["```ui", FORM, "```"].join("\n");
    const quoted = ["> ```ui", `> ${FORM}`, "> ```"].join("\n");
    for (const lead of [example, afterParagraph]) {
      const text = [lead, "", real, "", quoted].join("\n");
      // BB renders the real form and the quoted copy: renderer index 0 and 1.
      expect(uiFencePlace(text, 0, FORM)).toBe(0);
      expect(uiFencePlace(text, 1, FORM)).toBeNull();
      expect(renderedIndex(text, 0)).toBe(0);
    }
  });

  it("renders a fence in a list item by the item's content indent", () => {
    const text = ["- First", "", "  ```ui", `  ${FORM}`, "  ```", "", "Back outside:", "", "  ```ui", `  Text("no fence")`, "  ```"].join("\n");
    // The second one (two spaces, no list) still renders: up to 3 spaces open a fence anywhere.
    expect(uiFencePlace(text, 0, FORM)).toBe(0);
    expect(rendersUi(["Text:", "", "     ```ui", `     ${FORM}`, "     ```"].join("\n"), FORM)).toBe(false);
  });

  it("never closes a fence on a closing marker indented 4 spaces or more past its container, or after a tab", () => {
    for (const indent of ["    ", "\t"]) {
      const text = ["```md", "- An example:", "", `${indent}\`\`\``, `${indent}code`, `${indent}\`\`\``, "```", "", "```ui", FORM, "```"].join("\n");
      // The ```md block holds the indented example whole; the form after it is findFences' first ```ui.
      expect(uiFencePlace(text, 0, FORM), JSON.stringify(indent)).toBe(0);
    }
    // In a list item, its content indent plus 3 still closes, as in BB's Markdown. findFences allows 3 only, so
    // its count runs on past the next ```ui: that block gets no number («#?»), which names no block.
    const item = ["- Ship it?", "", "  ```ui", `  ${FORM}`, "     ```", "", "```ui", `Text("after")`, "```"].join("\n");
    expect(uiFencePlace(item, 0, FORM)).toBe(0);
    expect(uiFencePlace(item, 1, `Text("after")`)).toBeNull();
  });
});
