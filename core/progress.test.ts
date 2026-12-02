import { describe, expect, it } from "vitest";
import { barLabel, fillWidth, parseProgress, parseProgressLine } from "./progress";

describe("a status report's Progress block", () => {
  it("reads label, status, percent and the agent's ← here", () => {
    expect(parseProgressLine("[██████░░░░] Milestone B   60%  ← here")).toEqual({
      kind: "bar",
      label: "Milestone B",
      status: "60%",
      percent: 60,
      tone: "doing",
      here: true,
      threadIds: [],
    });
  });

  it("colours each line by what it says", () => {
    const tones = parseProgress(
      [
        "[██████████] Plan   done",
        "[███░░░░░░░] Build   30%",
        "[███░░░░░░░] CI   by itself",
        "[░░░░░░░░░░] ✋ Pick a name   needs you",
        "[██░░░░░░░░] Deploy   waiting for CI",
        "[░░░░░░░░░░] Launch   0%",
      ].join("\n"),
    ).map((row) => (row.kind === "bar" ? row.tone : row.kind));
    expect(tones).toEqual(["done", "doing", "auto", "you", "waiting", "todo"]);
  });

  it("hides {thr_…} tags and keeps the thread ids, also on plain lines", () => {
    const [bar, note] = parseProgress("[████░░░░░░] Child work   40% {thr_abc123}\nSee the child {thr_def456}\n\n");
    expect(bar).toMatchObject({ kind: "bar", label: "Child work", status: "40%", threadIds: ["thr_abc123"] });
    expect(note).toEqual({ kind: "text", text: "See the child", threadIds: ["thr_def456"] });
  });

  it("takes the raised hand off a needs-you label, since the bars draw their own", () => {
    expect(parseProgressLine("[░░░░] ✋ Answer the question   needs you")).toMatchObject({ label: "Answer the question", tone: "you" });
  });

  it("reads a status without column spacing, and the fill from the bar when there is no percent", () => {
    expect(parseProgressLine("[████░░░░] Review 50%")).toMatchObject({ label: "Review", status: "50%", percent: 50 });
    expect(parseProgressLine("[███░] Tests")).toMatchObject({ label: "Tests", status: "", percent: 75 });
  });

  it("fills a by-itself bar, empties a needs-you bar, and shows the real fill while a child works", () => {
    expect(fillWidth("auto", 20, false)).toBe(100);
    expect(fillWidth("you", 20, false)).toBe(0);
    expect(fillWidth("you", 20, true)).toBe(20);
    expect(fillWidth("doing", 140, false)).toBe(100);
    expect(barLabel("auto", 20, false)).toBe("happens by itself");
    expect(barLabel("you", 20, false)).toBe("needs you");
    expect(barLabel("doing", 33.4, false)).toBe("33%");
  });
});
