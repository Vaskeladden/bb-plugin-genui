import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCopies, sessionLeftovers } from "./copies";

const COPY_SID = "2dfc6e6a-2cc5-460f-8289-7b4a8434dfb5";
const SOURCE_SID = "6157bcc3-7828-44fd-9a29-f42e3e00259d";

describe("sessionLeftovers", () => {
  const root = "/home/p/.claude/projects";
  const file = `${root}/-Users-p-work/${COPY_SID}.jsonl`;

  it("deletes the session file and the folder beside it", () => {
    expect(sessionLeftovers(root, COPY_SID, new Set([SOURCE_SID]), [file])).toEqual([file, `${root}/-Users-p-work/${COPY_SID}`]);
  });

  it("deletes nothing for an id that is not a session id, or one the source has used", () => {
    expect(sessionLeftovers(root, "../../etc", new Set(), [file])).toEqual([]);
    expect(sessionLeftovers(root, COPY_SID, new Set([COPY_SID]), [file])).toEqual([]);
  });

  it("never deletes outside the projects folder, or deeper than one folder", () => {
    expect(sessionLeftovers(root, COPY_SID, new Set(), [`/tmp/x/${COPY_SID}.jsonl`])).toEqual([]);
    expect(sessionLeftovers(root, COPY_SID, new Set(), [`${root}/${COPY_SID}.jsonl`])).toEqual([]);
    expect(sessionLeftovers(root, COPY_SID, new Set(), [`${root}/a/b/${COPY_SID}.jsonl`])).toEqual([]);
    expect(sessionLeftovers(root, COPY_SID, new Set(), [`${root}/../x/${COPY_SID}.jsonl`])).toEqual([]);
    expect(sessionLeftovers(root, COPY_SID, new Set(), [`${root}/a/other.jsonl`])).toEqual([]);
  });
});

describe("a board copy's Claude session", () => {
  let projects: string;
  const folder = () => path.join(projects, "-Users-p-work");
  const sessionFile = (sid: string) => path.join(folder(), `${sid}.jsonl`);

  beforeEach(() => {
    projects = mkdtempSync(path.join(tmpdir(), "genui-copies-"));
    mkdirSync(path.join(folder(), COPY_SID, "subagents"), { recursive: true });
    writeFileSync(sessionFile(COPY_SID), "x".repeat(1000));
    writeFileSync(path.join(folder(), COPY_SID, "subagents", "a.jsonl"), "y".repeat(24));
    writeFileSync(sessionFile(SOURCE_SID), "source");
  });
  afterEach(() => rmSync(projects, { recursive: true, force: true }));

  /**
   * bb's events list as it answers: at most 100 events a page (a bigger limit is refused), newest first,
   * `beforeSeq` for the page before. The source has used `SOURCE_SID` in its oldest turn, then many turns
   * of another session, so its first page does not name `SOURCE_SID`.
   */
  function eventsOf(threadId: string, copySids: readonly string[], sourceTurns: number) {
    if (threadId !== "thr_source") return copySids.map((providerThreadId, seq) => ({ seq: seq + 1, type: "thread/identity", data: { providerThreadId } }));
    const later = "aaaaaaaa-2cc5-460f-8289-7b4a8434dfb5";
    return [SOURCE_SID, ...Array.from({ length: sourceTurns }, () => later)].map((providerThreadId, index) => ({
      seq: index + 1,
      type: index === 0 ? "thread/identity" : "turn/started",
      data: { providerThreadId },
    }));
  }

  async function start({ copySids = [COPY_SID] as readonly string[], deleteFails = false, sourceTurns = 3, pageFails = false } = {}) {
    const host = createFakePluginHost({ pluginId: "genui" });
    const logs: string[] = [];
    host.bb.log.info = (message: string) => void logs.push(message);
    host.bb.log.warn = (message: string) => void logs.push(`warn: ${message}`);
    const copies = createCopies(host.bb, { isPersonThread: () => true, claudeProjectsDir: projects });
    let next = 0;
    host.harness.sdk.stub("threads.fork", async () => ({ id: `thr_copy0${++next}` }));
    host.harness.sdk.stub("threads.delete", async () => {
      if (deleteFails) throw new Error("no");
      return { ok: true };
    });
    host.harness.sdk.stub("threads.archive", async () => ({ ok: true }));
    host.harness.sdk.stub(
      "threads.events.list",
      async ({ threadId, limit, order, beforeSeq }: { threadId: string; limit?: string; order?: string; beforeSeq?: string }) => {
        if (Number(limit ?? 100) > 100) throw new Error("HTTP 400: Thread event limit cannot exceed 100");
        if (pageFails && beforeSeq !== undefined) throw new Error("HTTP 500");
        const all = eventsOf(threadId, copySids, sourceTurns).filter((event) => beforeSeq === undefined || event.seq < Number(beforeSeq));
        const ordered = order === "desc" ? all.reverse() : all;
        return ordered.slice(0, Number(limit ?? 100));
      },
    );
    const idle = (id: string, providerId = "claude-code") =>
      host.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id, providerId }), lastAssistantText: "Done." });
    return { host, copies, logs, idle };
  }

  it("is deleted with the copy, and the bytes freed are logged", async () => {
    const { copies, logs, idle } = await start();
    await copies.run("thr_source", "update", "board");
    await idle("thr_copy01");
    expect(existsSync(sessionFile(COPY_SID))).toBe(false);
    expect(existsSync(path.join(folder(), COPY_SID))).toBe(false);
    expect(existsSync(sessionFile(SOURCE_SID))).toBe(true);
    expect(logs).toContain(`copy: deleted thr_copy01's Claude session ${COPY_SID}, 1024 bytes freed`);
  });

  it("is deleted with the copy when the source has more turns than one page of events, never the source's", async () => {
    const { copies, logs, idle } = await start({ sourceTurns: 250 });
    await copies.run("thr_source", "update", "board");
    await idle("thr_copy01");
    expect(logs.filter((line) => line.startsWith("warn:"))).toEqual([]);
    expect(existsSync(sessionFile(COPY_SID))).toBe(false);
    expect(existsSync(sessionFile(SOURCE_SID))).toBe(true);
  });

  it("reads a source with exactly one full page of events to its end", async () => {
    const { copies, logs, idle } = await start({ sourceTurns: 99 });
    await copies.run("thr_source", "update", "board");
    await idle("thr_copy01");
    expect(logs.filter((line) => line.startsWith("warn:"))).toEqual([]);
    expect(existsSync(sessionFile(COPY_SID))).toBe(false);
  });

  it("stays when bb answers the same page again, rather than reading in a loop", async () => {
    const { host, copies, logs, idle } = await start({ copySids: [COPY_SID], sourceTurns: 250 });
    host.harness.sdk.stub("threads.events.list", async ({ threadId }: { threadId: string }) =>
      threadId === "thr_source" ? eventsOf(threadId, [], 250).reverse().slice(0, 100) : eventsOf(threadId, [COPY_SID], 0),
    );
    await copies.run("thr_source", "update", "board");
    await idle("thr_copy01");
    expect(logs.some((line) => line.includes("did not page back"))).toBe(true);
    expect(existsSync(sessionFile(COPY_SID))).toBe(true);
  });

  it("stays when the source's events can't all be read, so its own session is never taken for the copy's", async () => {
    const { copies, idle } = await start({ copySids: [SOURCE_SID], sourceTurns: 250, pageFails: true });
    await copies.run("thr_source", "update", "board");
    await idle("thr_copy01");
    expect(existsSync(sessionFile(SOURCE_SID))).toBe(true);
    expect(existsSync(sessionFile(COPY_SID))).toBe(true);
  });

  it("stays for a Status copy, another provider, a failed delete, and the source's own session", async () => {
    for (const [purpose, options, provider] of [
      ["status", {}, "claude-code"],
      ["board", {}, "codex"],
      ["board", { deleteFails: true }, "claude-code"],
      ["board", { copySids: [SOURCE_SID] }, "claude-code"],
    ] as const) {
      const { copies, idle } = await start(options);
      await copies.run("thr_source", "update", purpose);
        await idle("thr_copy01", provider);
      expect(existsSync(sessionFile(COPY_SID))).toBe(true);
      expect(existsSync(sessionFile(SOURCE_SID))).toBe(true);
    }
  });
});
