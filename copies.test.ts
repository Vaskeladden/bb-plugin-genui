import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOARD_COPY_KEEP_MS, createCopies, sessionLeftovers, SWEEP_EVERY_MS, SWEEP_SERVICE } from "./copies";

const COPY_SID = "2dfc6e6a-2cc5-460f-8289-7b4a8434dfb5";
const SOURCE_SID = "6157bcc3-7828-44fd-9a29-f42e3e00259d";

/** Starts the plugin's sweep service, lets the sweep it starts with finish, and stops it. */
async function sweepOnce(host: ReturnType<typeof createFakePluginHost>): Promise<void> {
  const { controller, done } = host.harness.runService(SWEEP_SERVICE);
  // Let the first round run: abort stops a sweep between threads.
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await done;
}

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
    const copies = createCopies(host.bb, { newestBoard: async () => null, claudeProjectsDir: projects });
    let next = 0;
    host.harness.sdk.stub("threads.fork", async () => ({ id: `thr_copy0${++next}` }));
    host.harness.sdk.stub("threads.delete", async () => {
      if (deleteFails) throw new Error("no");
      return { ok: true };
    });
    host.harness.sdk.stub("threads.archive", async () => ({ ok: true }));
    // The board copy as the sweep finds it two days later: archived, and marked as the copy it was.
    let purpose = "board";
    let providerId = "claude-code";
    host.harness.sdk.stub("threads.list", async () => [
      makeThreadResponse({ id: "thr_copy01", providerId, originPluginId: "genui", archivedAt: Date.now() - 2 * BOARD_COPY_KEEP_MS }),
    ]);
    host.harness.sdk.stub("threads.getPluginMetadata", async () => ({ copyOf: "thr_source", purpose }));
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
    const idle = (id: string) => host.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id }), lastAssistantText: "Done." });
    /** The copy ends, then a sweep finds it archived. */
    const endAndSweep = async (as: { purpose?: string; providerId?: string } = {}) => {
      purpose = as.purpose ?? "board";
      providerId = as.providerId ?? "claude-code";
      await idle("thr_copy01");
      await sweepOnce(host);
    };
    return { host, copies, logs, idle, endAndSweep };
  }

  it("stays while the copy is only archived", async () => {
    const { copies, idle } = await start();
    await copies.run("thr_source", "update", "board");
    await idle("thr_copy01");
    expect(existsSync(sessionFile(COPY_SID))).toBe(true);
  });

  it("keeps the record of a copy that could not be archived, so it is put away later", async () => {
    const { host, copies, logs, idle } = await start();
    host.harness.sdk.stub("threads.archive", async () => {
      throw new Error("HTTP 500");
    });
    await copies.run("thr_source", "update", "board");
    await idle("thr_copy01");
    expect(logs).toContain("warn: copy: could not put thr_copy01 away: HTTP 500");
    expect(await host.bb.storage.kv.list("copy:")).toEqual(["copy:thr_copy01"]);

    host.harness.sdk.stub("threads.archive", async () => ({ ok: true }));
    await idle("thr_copy01");
    expect(await host.bb.storage.kv.list("copy:")).toEqual([]);
  });

  it("is deleted with the copy, and the bytes freed are logged", async () => {
    const { copies, logs, endAndSweep } = await start();
    await copies.run("thr_source", "update", "board");
    await endAndSweep();
    expect(existsSync(sessionFile(COPY_SID))).toBe(false);
    expect(existsSync(path.join(folder(), COPY_SID))).toBe(false);
    expect(existsSync(sessionFile(SOURCE_SID))).toBe(true);
    expect(logs).toContain(`copy: deleted thr_copy01's Claude session ${COPY_SID}, 1024 bytes freed`);
  });

  it("is deleted with the copy when the source has more turns than one page of events, never the source's", async () => {
    const { copies, logs, endAndSweep } = await start({ sourceTurns: 250 });
    await copies.run("thr_source", "update", "board");
    await endAndSweep();
    expect(logs.filter((line) => line.startsWith("warn:"))).toEqual([]);
    expect(existsSync(sessionFile(COPY_SID))).toBe(false);
    expect(existsSync(sessionFile(SOURCE_SID))).toBe(true);
  });

  it("reads a source with exactly one full page of events to its end", async () => {
    const { copies, logs, endAndSweep } = await start({ sourceTurns: 99 });
    await copies.run("thr_source", "update", "board");
    await endAndSweep();
    expect(logs.filter((line) => line.startsWith("warn:"))).toEqual([]);
    expect(existsSync(sessionFile(COPY_SID))).toBe(false);
  });

  it("stays when bb answers the same page again, rather than reading in a loop", async () => {
    const { host, copies, logs, endAndSweep } = await start({ copySids: [COPY_SID], sourceTurns: 250 });
    host.harness.sdk.stub("threads.events.list", async ({ threadId }: { threadId: string }) =>
      threadId === "thr_source" ? eventsOf(threadId, [], 250).reverse().slice(0, 100) : eventsOf(threadId, [COPY_SID], 0),
    );
    await copies.run("thr_source", "update", "board");
    await endAndSweep();
    expect(logs.some((line) => line.includes("did not page back"))).toBe(true);
    expect(existsSync(sessionFile(COPY_SID))).toBe(true);
  });

  it("stays when the source's events can't all be read, so its own session is never taken for the copy's", async () => {
    const { host, copies, endAndSweep } = await start({ copySids: [SOURCE_SID], sourceTurns: 250, pageFails: true });
    await copies.run("thr_source", "update", "board");
    await endAndSweep();
    expect(host.harness.sdk.callsTo("threads.delete")).toEqual([]);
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
      const { copies, endAndSweep } = await start(options);
      await copies.run("thr_source", "update", purpose);
      await endAndSweep({ purpose, providerId: provider });
      expect(existsSync(sessionFile(COPY_SID))).toBe(true);
      expect(existsSync(sessionFile(SOURCE_SID))).toBe(true);
    }
  });
});

describe("the sweep of archived board copies", () => {
  afterEach(() => void vi.useRealTimers());

  const NOW = Date.UTC(2026, 11, 12);
  const old = NOW - BOARD_COPY_KEEP_MS - 1_000;
  const marker = (purpose: string) => ({ copyOf: "thr_source", purpose });

  /** bb with `threads` archived and their plugin metadata by thread id; a deleted thread leaves the list. */
  function bbWith(threads: { id: string; archivedAt: number; originPluginId?: string }[], metadata: Record<string, Record<string, string>>) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(NOW);
    const host = createFakePluginHost({ pluginId: "genui" });
    const logs: string[] = [];
    host.bb.log.info = (message: string) => void logs.push(message);
    host.bb.log.warn = (message: string) => void logs.push(`warn: ${message}`);
    createCopies(host.bb, { newestBoard: async () => null });
    const rows = threads.map((thread) => makeThreadResponse({ originPluginId: "genui", providerId: "codex", ...thread }));
    const deleted: string[] = [];
    const failing = new Set<string>();
    host.harness.sdk.stub("threads.list", async ({ limit, offset }: { limit: number; offset: number }) =>
      rows.filter((row) => !deleted.includes(row.id)).slice(offset, offset + limit),
    );
    host.harness.sdk.stub("threads.getPluginMetadata", async ({ threadId }: { threadId: string }) => metadata[threadId] ?? {});
    host.harness.sdk.stub("threads.delete", async ({ threadId }: { threadId: string }) => {
      if (failing.has(threadId)) throw new Error("HTTP 500");
      deleted.push(threadId);
      return { ok: true };
    });
    return { host, logs, deleted, failing };
  }

  it("deletes only board copies archived a day or more ago", async () => {
    const { host, logs, deleted } = bbWith(
      [
        { id: "thr_oldboard", archivedAt: old },
        { id: "thr_newboard", archivedAt: NOW - BOARD_COPY_KEEP_MS + 1_000 },
        { id: "thr_oldstatus", archivedAt: old },
        { id: "thr_oldultra", archivedAt: old },
        { id: "thr_spawned", archivedAt: old },
        { id: "thr_foreign", archivedAt: old, originPluginId: "other" },
      ],
      {
        thr_oldboard: marker("board"),
        thr_newboard: marker("board"),
        thr_oldstatus: marker("status"),
        thr_oldultra: marker("ultra"),
        thr_spawned: { audience: "person" },
        thr_foreign: marker("board"),
      },
    );
    await sweepOnce(host);
    expect(deleted).toEqual(["thr_oldboard"]);
    expect(host.harness.sdk.callsTo("threads.list")[0]?.[0]).toMatchObject({ archived: true, includeHidden: true, originPluginId: "genui" });
    expect(logs).toEqual(["copy: deleted archived board copy thr_oldboard of thr_source"]);
  });

  it("reads past the first page of archived threads", async () => {
    const many = Array.from({ length: 450 }, (_, index) => ({ id: `thr_copy${index}`, archivedAt: old }));
    const { host, deleted } = bbWith(many, Object.fromEntries(many.map(({ id }) => [id, marker("board")])));
    await sweepOnce(host);
    expect(deleted).toHaveLength(450);
  });

  it("logs a delete that fails, goes on with the others, and tries it again an hour later", async () => {
    const { host, logs, deleted, failing } = bbWith(
      [
        { id: "thr_stuck", archivedAt: old },
        { id: "thr_oldboard", archivedAt: old },
      ],
      { thr_stuck: marker("board"), thr_oldboard: marker("board") },
    );
    failing.add("thr_stuck");
    const { controller, done } = host.harness.runService(SWEEP_SERVICE);
    await vi.advanceTimersByTimeAsync(0);
    expect(deleted).toEqual(["thr_oldboard"]);
    expect(logs).toContain("warn: copy: could not delete archived board copy thr_stuck: HTTP 500");

    failing.clear();
    await vi.advanceTimersByTimeAsync(SWEEP_EVERY_MS - 1);
    expect(deleted).toEqual(["thr_oldboard"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(deleted).toEqual(["thr_oldboard", "thr_stuck"]);
    controller.abort();
    await done;
  });
});
