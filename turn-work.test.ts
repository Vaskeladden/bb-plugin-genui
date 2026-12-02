import { describe, expect, it } from "vitest";
import { readOnlyCommand, turnsWork, type TurnEvent } from "./turn-work";

const NO_OUTPUT = "[bb system]\n\n@thread:thr_child completed:\n\nNo final output was recorded.";

/** Events of turns, oldest first, as bb records them: each message requested, the turn started, the message accepted, its items. */
function turns(...list: { initiator?: string; inputs?: string[]; items: Record<string, unknown>[] }[]): TurnEvent[] {
  const events: TurnEvent[] = [];
  let seq = 0;
  list.forEach(({ initiator = "system", inputs = [NO_OUTPUT], items }, index) => {
    const turnId = `t${index}`;
    inputs.forEach((text, n) => events.push({ seq: ++seq, type: "client/turn/requested", scope: { kind: "thread" }, data: { requestId: `r${index}.${n}`, initiator, input: [{ type: "text", text }] } }));
    events.push({ seq: ++seq, type: "turn/started", scope: { kind: "turn", turnId }, data: {} });
    inputs.forEach((_, n) => events.push({ seq: ++seq, type: "turn/input/accepted", scope: { kind: "turn", turnId }, data: { clientRequestId: `r${index}.${n}` } }));
    for (const item of items) events.push({ seq: ++seq, type: "item/completed", scope: { kind: "turn", turnId }, data: { item } });
  });
  return events;
}
const read = (command: string) => ({ type: "commandExecution", command });
const tool = (name: string) => ({ type: "toolCall", tool: name, status: "completed", result: name === "show_board" ? "On the status board as version 3 of «Launch», an update" : "ok" });
const say = (text: string) => ({ type: "agentMessage", text });

describe("what a thread's turns did for its board", () => {
  it("calls a wake-up with no news empty when its agent only read and said a line", () => {
    expect(turnsWork(turns({ items: [read("bb thread show thr_child 2>&1 | sed -n 2p"), tool("thread_state"), say("Still waiting.")] }))).toBe("empty");
    expect(turnsWork(turns({ items: [{ type: "reasoning" }, read("gh pr view 4 --json state -q .state 2>/dev/null"), say("Open.")] }))).toBe("empty");
  });

  it("calls a turn with no reply that only reported its state empty, whoever started it", () => {
    expect(turnsWork(turns({ initiator: "user", inputs: ["ok"], items: [tool("thread_state")] }))).toBe("empty");
  });

  it("counts as work a person's message, a wake-up with news, a change, and a long answer", () => {
    expect(turnsWork(turns({ initiator: "user", inputs: ["thanks"], items: [say("You're welcome.")] }))).toBe("work");
    expect(turnsWork(turns({ inputs: ["[bb system]\n\n@thread:thr_child completed:\n\nAll three PRs merged."], items: [tool("thread_state"), say("Noted.")] }))).toBe("work");
    expect(turnsWork(turns({ items: [read("gh pr merge 4"), say("Merged.")] }))).toBe("work");
    expect(turnsWork(turns({ items: [read("bb thread show x > out.txt"), say("ok")] }))).toBe("work");
    expect(turnsWork(turns({ items: [{ type: "fileChange" }, say("ok")] }))).toBe("work");
    expect(turnsWork(turns({ items: [tool("bb_workflow_run"), say("ok")] }))).toBe("work");
    expect(turnsWork(turns({ items: [read("bb thread show x"), say("x".repeat(601))] }))).toBe("work");
  });

  it("counts a turn whose messages can't all be found as work, and a no-news wake-up queued with a person's message too", () => {
    const missing = turns({ items: [say("Still waiting.")] }).filter((event) => event.type !== "client/turn/requested");
    expect(turnsWork(missing)).toBe("work");
    expect(turnsWork(turns({ inputs: [NO_OUTPUT, "Please also check the logs"], items: [say("ok")] }))).toBe("work");
  });

  it("calls a turn that published the board and then only reported a board turn; work after it is work", () => {
    expect(turnsWork(turns({ initiator: "user", inputs: ["status?"], items: [read("git push"), tool("show_board"), tool("thread_state"), say("On the board.")] }))).toBe("board");
    expect(turnsWork(turns({ initiator: "user", inputs: ["go"], items: [tool("show_board"), { type: "fileChange" }, say("Done.")] }))).toBe("work");
    // A show_board whose check failed stored nothing: the turn is work, not a board.
    const failed = { type: "toolCall", tool: "show_board", status: "completed", result: "Nothing was stored: 1 block failed the check." };
    expect(turnsWork(turns({ initiator: "user", inputs: ["status?"], items: [failed, say("The board failed.")] }))).toBe("work");
  });

  it("calls a board published with bb genui show-board a board turn, unless it failed or the command did more", () => {
    const shell = (command: string, aggregatedOutput: string) => ({ type: "commandExecution", command, aggregatedOutput });
    const stored = "On the status board as version 4 of «Launch», an update (not checked again).";
    const write = { type: "fileChange" };
    expect(turnsWork(turns({ initiator: "user", inputs: ["status?"], items: [write, shell("bb genui show-board board.md", stored), say("Done.")] }))).toBe("board");
    expect(turnsWork(turns({ initiator: "user", inputs: ["status?"], items: [shell('"$BB_CLI" genui show-board /tmp/b.md --title Launch', stored)] }))).toBe("board");
    expect(turnsWork(turns({ initiator: "user", inputs: ["go"], items: [shell("git push && bb genui show-board b.md", stored)] }))).toBe("work");
    expect(turnsWork(turns({ initiator: "user", inputs: ["go"], items: [shell("bb genui show-board b.md", "Nothing was stored: 1 block failed the check.")] }))).toBe("work");
    expect(turnsWork(turns({ initiator: "user", inputs: ["go"], items: [shell("bb genui board", stored)] }))).toBe("work");
    // Something run after the publish is not a board's.
    expect(turnsWork(turns({ initiator: "user", inputs: ["go"], items: [shell("bb genui show-board b.md && echo enabled > feature.conf", stored)] }))).toBe("work");
    expect(turnsWork(turns({ initiator: "user", inputs: ["go"], items: [shell("bb genui show-board b.md; git push", stored)] }))).toBe("work");
    expect(turnsWork(turns({ initiator: "user", inputs: ["status?"], items: [shell("bb genui show-board b.md 2>&1", stored)] }))).toBe("board");
    // An operator in quotes is a title's, not the shell's; one in a "$(…)" still runs.
    expect(turnsWork(turns({ initiator: "user", inputs: ["status?"], items: [shell(`bb genui show-board b.md --title 'R&D' --new`, stored)] }))).toBe("board");
    expect(turnsWork(turns({ initiator: "user", inputs: ["status?"], items: [shell(`bb genui show-board b.md --title "R&D; Q4"`, stored)] }))).toBe("board");
    expect(turnsWork(turns({ initiator: "user", inputs: ["go"], items: [shell(`bb genui show-board b.md --title "$(git push)"`, stored)] }))).toBe("work");
    // Another thread's board: this one's is no more current for it.
    expect(turnsWork(turns({ initiator: "user", inputs: ["go"], items: [shell("bb genui show-board b.md --thread thr_other", stored)] }))).toBe("work");
  });

  it("lets the newest turn that did something decide, and reads only the turns after a seq", () => {
    const work = { initiator: "user", inputs: ["go"], items: [{ type: "fileChange" }] };
    const board = { initiator: "user", inputs: ["status"], items: [tool("show_board")] };
    const empty = { items: [say("Waiting.")] };
    expect(turnsWork(turns(work, empty))).toBe("work");
    expect(turnsWork(turns(work, board, empty))).toBe("board");
    expect(turnsWork(turns(board, work, empty))).toBe("work");
    const events = turns(work, empty);
    const secondStarted = events.filter((event) => event.type === "turn/started")[1]!.seq;
    expect(turnsWork(events, secondStarted - 1)).toBe("empty");
    expect(turnsWork([])).toBe("empty");
  });

  it("reads a command as read-only only when none of its words change anything", () => {
    for (const command of ["bb thread show thr_x 2>&1 | grep -E 'Pull request'", "gh pr view 4 --json state -q .state", "git log --oneline -3 >/dev/null", "sed -n 2p file"]) {
      expect(readOnlyCommand(command)).toBe(true);
    }
    for (const command of ["git push", "sed -i '' s/a/b/ f", "bb thread tell thr_x hi", "echo x > f", "bash -c 'ls'", "python3 x.py", 42]) {
      expect(readOnlyCommand(command)).toBe(false);
    }
  });
});
