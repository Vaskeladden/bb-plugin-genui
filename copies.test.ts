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

  async function start({ copySids = [COPY_SID] as readonly string[], deleteFails = false } = {}) {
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
    host.harness.sdk.stub("threads.events.list", async ({ threadId }: { threadId: string }) =>
      (threadId === "thr_source" ? [SOURCE_SID] : copySids).map((providerThreadId, seq) => ({ seq, type: "thread/identity", data: { providerThreadId } })),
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
