import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "./server";

describe("the plugin's settings", () => {
  it("lists Animations, on by default, beside Web lookups", async () => {
    const host = createFakePluginHost({ pluginId: "genui" });
    await plugin(host.bb);
    expect(host.harness.registrations.settingsDescriptors).toMatchObject({
      animations: { type: "boolean", label: "Animations", default: true },
      webLookups: { type: "boolean", label: "Web lookups", default: true },
    });
  });
});

describe("the status board", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const ctx = { threadId: "thr_board", projectId: "proj_1", signal: new AbortController().signal };
  const report = (line: string): string => ["On track.", "", "```ui", `Card("Status", [Text("${line}")])`, "```"].join("\n");
  /** A session a person reads, as BB resolves it for the configure hook. */
  const session = (id: string) => ({
    pluginMetadata: {},
    thread: { id, title: null, parentThreadId: null, sourceThreadId: null },
    project: { id: ctx.projectId, kind: "standard" as const, name: "p", gitRemoteUrl: null },
    environment: { id: "env", name: null, path: null, branchName: null, workspaceProvisionType: null },
    host: { id: "h", name: "h" },
    provider: { id: "claude-code", model: "m", capabilities: { supportsNativeUserQuestion: false } },
    origin: { kind: null, pluginId: null },
  });

  async function start() {
    const host = createFakePluginHost({ pluginId: "genui" });
    await plugin(host.bb);
    const tool = host.harness.registrations.agentTools.find((candidate) => candidate.name === "show_board");
    if (tool === undefined) throw new Error("show_board is not registered");
    const show = async (input: unknown) => {
      const parsed = tool.parse(input);
      if (!parsed.ok) throw new Error(parsed.error);
      const result = await tool.execute(parsed.value, ctx);
      if (typeof result === "string") return { isError: false, text: result };
      return { isError: result.isError === true, text: result.content.map((part) => (part.type === "text" ? part.text : "")).join("") };
    };
    const get = (id: string | null) =>
      host.harness.callRpc("board_get", { threadId: ctx.threadId, id }) as Promise<{
        versions: { id: string; board: string; title: string; at: number; chat?: number | null; kind?: string }[];
        shown: { id: string; content: string } | null;
        clearedAt: number | null;
      }>;
    return { host, show, get };
  }

  it("passes the board's Update and New board on to the status plugin, and says why when it can't", async () => {
    const { host } = await start();
    host.harness.sdk.stub("plugins.callRpc", async () => ({ ok: true, children: 2 }));
    expect(await host.harness.callRpc("board_request", { threadId: ctx.threadId, mode: "new" })).toEqual({ ok: true });
    expect(host.harness.sdk.callsTo("plugins.callRpc").at(-1)?.[0]).toMatchObject({
      pluginId: "vaskeladden-bb",
      method: "thread_status_request",
      input: { threadId: ctx.threadId, kind: "ultra", board: "new" },
    });

    host.harness.sdk.stub("plugins.callRpc", async () => {
      throw new Error("plugin vaskeladden-bb is not installed");
    });
    expect(await host.harness.callRpc("board_request", { threadId: ctx.threadId, mode: "update" })).toEqual({
      ok: false,
      message: "plugin vaskeladden-bb is not installed",
    });
  });

  it("has no board until one is published", async () => {
    const { get, host } = await start();
    expect(await get(null)).toEqual({ versions: [], shown: null, clearedAt: null, copy: null, behind: false });
    const cli = await host.harness.runCli(["board"], { threadId: ctx.threadId });
    expect(cli.exitCode).toBe(1);
  });

  it("keeps every update as a version of the same board and announces each", async () => {
    const { show, get, host } = await start();
    const first = await show({ content: report("first"), title: "Launch" });
    expect(first).toMatchObject({ isError: false });
    expect(first.text).toContain("version 1 of «Launch», an update (not checked again)");
    expect(first.text).toContain("A background copy brings it up to date when the user opens it after your turns did work");
    const second = await show({ content: report("second") });
    expect(second.text).toContain("version 2 of «Launch»");

    const newest = await get(null);
    expect(newest.versions.map(({ title, board }) => [title, board])).toEqual([
      ["Launch", newest.versions[0]?.id],
      ["Launch", newest.versions[0]?.id],
    ]);
    expect(newest.shown).toEqual({ id: newest.versions[1]?.id, content: report("second") });
    // The earlier version is still what it was.
    expect((await get(newest.versions[0]!.id)).shown?.content).toBe(report("first"));
    expect(host.harness.realtimeSignals).toEqual([
      { channel: "board", payload: { threadId: ctx.threadId, id: newest.versions[0]?.id, kind: "update" } },
      { channel: "board", payload: { threadId: ctx.threadId, id: newest.versions[1]?.id, kind: "update" } },
    ]);

    const cli = await host.harness.runCli(["board"], { threadId: ctx.threadId });
    expect(cli.exitCode).toBe(0);
    expect(cli.stdout).toContain("«Launch», version 2 (an update, not checked again)");
    expect(cli.stdout).toContain(report("second"));
    expect(cli.stdout).not.toContain("Not the newest");

    // An answer from the board names the version it was picked on: that one can be printed, and says it was replaced.
    const earlier = await host.harness.runCli(["board", "--version", newest.versions[0]!.id], { threadId: ctx.threadId });
    expect(earlier.exitCode).toBe(0);
    expect(earlier.stdout).toContain("«Launch», version 1 (an update, not checked again), published");
    expect(earlier.stdout).toContain("Not the newest: «Launch», version 2");
    expect(earlier.stdout).toContain(report("first"));
    const missing = await host.harness.runCli(["board", "--version", "nope"], { threadId: ctx.threadId });
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toContain("no board version nope");
  });

  it("records the chat message a version was made after, and prints it as a link", async () => {
    const { show, get, host } = await start();
    host.harness.sdk.stub("threads.events.list", async () => [
      { seq: 41, type: "item/completed", data: { item: { type: "commandExecution" } } },
      { seq: 40, type: "item/completed", data: { item: { type: "agentMessage" } } },
      { seq: 12, type: "client/turn/requested", data: {} },
    ]);
    await show({ content: report("first"), title: "Launch" });
    // The other events read is the latest clear's.
    const chatRead = host.harness.sdk.callsTo("threads.events.list").find(([args]) => !(args as { types: string[] }).types.includes("thread/context/cleared"));
    expect(chatRead?.[0]).toMatchObject({
      threadId: ctx.threadId,
      order: "desc",
      types: ["client/turn/requested", "item/completed"],
    });
    expect((await get(null)).versions[0]).toMatchObject({ chat: 40 });
    const cli = await host.harness.runCli(["board"], { threadId: ctx.threadId });
    expect(cli.stdout).toContain(` at @thread:${ctx.threadId}#msg=40`);
  });

  it("publishes without the link when the thread's events can't be read", async () => {
    const { show, get, host } = await start();
    host.harness.sdk.stub("threads.events.list", async () => {
      throw new Error("HTTP 500");
    });
    expect(await show({ content: report("first") })).toMatchObject({ isError: false });
    expect((await get(null)).versions[0]).toMatchObject({ chat: null });
    const cli = await host.harness.runCli(["board"], { threadId: ctx.threadId });
    expect(cli.stdout).not.toContain("#msg=");
  });

  it("counts a version as an Ultrastatus only when it says it is one", async () => {
    const { show, get, host } = await start();
    const ultra = await show({ content: report("checked"), title: "Launch", kind: "ultrastatus" });
    expect(ultra.text).toContain("version 1 of «Launch», an Ultrastatus");
    await show({ content: report("from the work") });
    expect((await get(null)).versions.map(({ kind }) => kind)).toEqual(["ultrastatus", "update"]);
    const cli = await host.harness.runCli(["board", "--version", (await get(null)).versions[0]!.id], { threadId: ctx.threadId });
    expect(cli.stdout).toContain("«Launch», version 1 (an Ultrastatus), published");
  });

  it("leaves the board to a background copy, and tells a thread that can't be copied to make and keep it itself", async () => {
    const { show, host } = await start();
    const configure = host.harness.registrations.agentConfigurationProvider!;
    const instructionsFor = host.harness.registrations.instructionProvider!;
    configure(session(ctx.threadId));
    configure(session("thr_other"));
    const copied = instructionsFor({ threadId: ctx.threadId, projectId: ctx.projectId });
    expect(copied).toContain("A background copy makes the first board after your first reply");
    expect(copied).not.toContain("This thread has none yet");

    // bb refuses to fork these threads (their agent can't be forked): they keep their board themselves.
    host.harness.sdk.stub("threads.fork", async () => {
      throw new Error("provider does not support fork");
    });
    for (const threadId of [ctx.threadId, "thr_other"]) {
      expect(await host.harness.callRpc("copy_run", { threadId, text: "Status", purpose: "status" })).toEqual({ ok: false, message: "provider does not support fork" });
    }
    const before = instructionsFor({ threadId: ctx.threadId, projectId: ctx.projectId });
    expect(before).toContain("This thread has none yet");
    expect(before).not.toContain("This thread has a status board");
    await show({ content: report("first") });
    expect(instructionsFor({ threadId: ctx.threadId, projectId: ctx.projectId })).toContain("This thread has a status board");
    expect(instructionsFor({ threadId: "thr_other", projectId: ctx.projectId })).toContain("This thread has none yet");
  });

  it("has a background copy make a thread's first board, once, even while its agent works", async () => {
    const { show, host } = await start();
    const thread = { status: "running", archivedAt: null as number | null };
    host.harness.sdk.stub("threads.get", async () => thread);
    host.harness.sdk.stub("threads.fork", async () => ({ id: "thr_copy01" }));
    const events: { seq: number; type: string; data: unknown }[] = [{ seq: 4, type: "item/completed", data: { item: { type: "agentMessage" } } }];
    host.harness.sdk.stub("threads.events.list", async () => events);
    const begin = (force = false) => host.harness.callRpc("board_start", { threadId: ctx.threadId, force });

    thread.archivedAt = 1;
    expect(await begin()).toEqual({ status: "archived" });
    thread.archivedAt = null;
    events.length = 0;
    expect(await begin()).toEqual({ status: "no-history" });
    expect(host.harness.sdk.callsTo("threads.fork")).toEqual([]);

    events.push({ seq: 4, type: "item/completed", data: { item: { type: "agentMessage" } } });
    expect(await begin()).toEqual({ status: "busy" });
    expect(host.harness.sdk.callsTo("threads.fork")).toEqual([]);
    events.unshift({ seq: 5, type: "turn/completed", data: {} });
    expect(await begin()).toEqual({ status: "asked" });
    expect(host.harness.sdk.callsTo("threads.fork").at(-1)?.[0]).toMatchObject({
      sourceThreadId: ctx.threadId,
      visibility: "hidden",
      lifecycleOwnerThreadId: ctx.threadId,
      pluginMetadata: { copyOf: ctx.threadId, purpose: "board" },
      input: [{ type: "text", text: expect.stringContaining("[status board] Bring this thread's status board up to date") }],
    });
    expect(host.harness.sdk.callsTo("threads.send")).toEqual([]);
    expect(await begin()).toEqual({ status: "already-asked" });

    await show({ content: report("first") });
    expect(await begin(true)).toEqual({ status: "has-board" });
  });

  it("asks a thread that can't be copied for its first board, once, and only when that makes sense", async () => {
    const { host } = await start();
    const thread = { status: "idle", archivedAt: null as number | null };
    host.harness.sdk.stub("threads.get", async () => thread);
    host.harness.sdk.stub("threads.send", async () => undefined);
    host.harness.sdk.stub("threads.fork", async () => {
      throw new Error("provider does not support fork");
    });
    await host.harness.callRpc("copy_run", { threadId: ctx.threadId, text: "Status", purpose: "status" });
    const events = [{ seq: 4, type: "item/completed", data: { item: { type: "agentMessage" } } }];
    host.harness.sdk.stub("threads.events.list", async () => events);
    const begin = (force = false) => host.harness.callRpc("board_start", { threadId: ctx.threadId, force });

    thread.status = "running";
    expect(await begin()).toEqual({ status: "busy" });
    thread.status = "idle";
    expect(await begin()).toEqual({ status: "asked" });
    expect(host.harness.sdk.callsTo("threads.send").at(-1)?.[0]).toMatchObject({
      threadId: ctx.threadId,
      mode: "queue-if-active",
      input: [{ type: "text", text: expect.stringContaining("[status board] This thread has no status board yet") }],
    });
    expect(await begin()).toEqual({ status: "already-asked" });
    expect(await begin(true)).toEqual({ status: "asked" });
    expect(host.harness.sdk.callsTo("threads.send")).toHaveLength(2);

    host.harness.sdk.stub("threads.get", async () => {
      throw new Error("thread not found");
    });
    expect(await host.harness.callRpc("board_start", { threadId: "thr_gone", force: false })).toEqual({ status: "failed", message: "thread not found" });
  });

  /**
   * A thread's events as bb lists them (at most 100 a page, newest first with `beforeSeq`, filtered by
   * type), and helpers that add a turn: a person's message, or bb's wake-up when a child ended
   * without output, with what the agent did.
   */
  function threadEvents(host: ReturnType<typeof createFakePluginHost>) {
    const events: { seq: number; type: string; scope: unknown; data: unknown }[] = [];
    let seq = 0;
    let turns = 0;
    host.harness.sdk.stub(
      "threads.events.list",
      async ({ threadId, types, order, limit, beforeSeq }: { threadId: string; types?: string[]; order?: string; limit?: string; beforeSeq?: string }) => {
        if (Number(limit ?? 100) > 100) throw new Error("HTTP 400: Thread event limit cannot exceed 100");
        const own = threadId === ctx.threadId ? events : [];
        const found = own.filter((event) => (types === undefined || types.includes(event.type)) && (beforeSeq === undefined || event.seq < Number(beforeSeq)));
        return (order === "desc" ? [...found].reverse() : found).slice(0, Number(limit ?? 100));
      },
    );
    const add = (type: string, data: unknown, turnId: string | null = null) =>
      events.push({ seq: ++seq, type, scope: turnId === null ? { kind: "thread" } : { kind: "turn", turnId }, data });
    const turn = (initiator: string, text: string, items: Record<string, unknown>[]) => {
      const turnId = `t${++turns}`;
      add("client/turn/requested", { requestId: `creq_${turnId}`, initiator, input: [{ type: "text", text }] });
      add("turn/started", { providerThreadId: "6157bcc3-7828-44fd-9a29-f42e3e00259d" }, turnId);
      add("turn/input/accepted", { clientRequestId: `creq_${turnId}` }, turnId);
      for (const item of items) add("item/completed", { item }, turnId);
      add("turn/completed", {}, turnId);
    };
    return {
      /** A person asked, and the agent did `items`. */
      long: (items: Record<string, unknown>[]) => turn("user", "Fix it", items),
      /** A person asked, and the agent changed a file. */
      work: () => turn("user", "Fix it", [{ type: "fileChange" }, { type: "agentMessage", text: "Fixed." }]),
      /** A child ended without output; the agent read its state and said a line. */
      empty: () =>
        turn("system", "[bb system]\n\n@thread:thr_child completed:\n\nNo final output was recorded.", [
          { type: "commandExecution", command: "bb thread show thr_child 2>&1 | sed -n 2p" },
          { type: "toolCall", tool: "thread_state" },
          { type: "agentMessage", text: "Still waiting for the child." },
        ]),
      /** The agent published the board itself. */
      board: () =>
        turn("user", "Status?", [
          { type: "toolCall", tool: "show_board", status: "completed", result: "On the status board as version 2 of «Launch», an update" },
          { type: "agentMessage", text: "On the board." },
        ]),
      /** A turn that started and has not finished yet. */
      begin: () => {
        const turnId = `t${++turns}`;
        add("client/turn/requested", { requestId: `creq_${turnId}`, initiator: "user", input: [{ type: "text", text: "Go on" }] });
        add("turn/started", {}, turnId);
        add("turn/input/accepted", { clientRequestId: `creq_${turnId}` }, turnId);
        return {
          end: () => {
            add("item/completed", { item: { type: "fileChange" } }, turnId);
            add("turn/completed", {}, turnId);
          },
        };
      },
    };
  }

  it.each([
    { name: "ordinary", parentThreadId: null, sourceThreadId: null, originPluginId: null },
    { name: "visible child", parentThreadId: "thr_parent", sourceThreadId: null, originPluginId: null },
    { name: "model continuation", parentThreadId: null, sourceThreadId: "thr_old", originPluginId: "model-picker" },
  ])("publishes the first board of a $name thread after a short answer, without a panel or a chat request", async (fields) => {
    const { host, get } = await start();
    const thread = makeThreadResponse({ id: ctx.threadId, ...fields, status: "idle" });
    if (fields.parentThreadId !== null) {
      const base = session(ctx.threadId);
      expect(host.harness.registrations.agentConfigurationProvider!({ ...base, thread: { ...base.thread, parentThreadId: fields.parentThreadId } }).tools).toEqual([]);
      expect(host.harness.registrations.instructionProvider!(ctx)).toBeNull();
    }
    const turns = threadEvents(host);
    host.harness.sdk.stub("threads.get", async () => thread);
    host.harness.sdk.stub("threads.fork", async () => ({ id: "thr_first" }));
    host.harness.sdk.stub("threads.archive", async () => ({ ok: true }));
    const idle = () => host.harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: "Four." });
    turns.long([{ type: "agentMessage", text: "Four." }]);
    await idle();
    expect(host.harness.sdk.callsTo("threads.fork")[0]?.[0]).toMatchObject({
      sourceThreadId: thread.id, visibility: "hidden", pluginMetadata: { copyOf: thread.id, purpose: "board" },
      input: [{ text: expect.stringContaining("even a single quick question") }],
    });
    await idle();
    turns.work();
    await idle();
    await host.harness.callAgentTool("show_board", { content: report("Four.") }, { threadId: "thr_first" });
    await host.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: "thr_first", visibility: "hidden" }), lastAssistantText: "Published." });
    expect(await get(null)).toMatchObject({ shown: { content: report("Four.") }, behind: true, copy: null });
    turns.work();
    await idle();
    expect(host.harness.sdk.callsTo("threads.fork")).toHaveLength(1);
    expect(host.harness.sdk.callsTo("threads.send")).toEqual([]);
  });

  it("shares one fork with a simultaneous panel open and clears the first turn even in the same millisecond", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { host, get } = await start();
    const thread = makeThreadResponse({ id: ctx.threadId, status: "idle" });
    threadEvents(host).work();
    host.harness.sdk.stub("threads.get", async () => thread);
    host.harness.sdk.stub("threads.fork", async () => ({ id: "thr_first" }));
    host.harness.sdk.stub("threads.archive", async () => ({ ok: true }));
    await Promise.all([
      host.harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: "Done." }),
      host.harness.callRpc("board_look", { threadId: thread.id, explicit: false }),
      host.harness.callRpc("board_start", { threadId: thread.id, force: false }),
    ]);
    await host.harness.callAgentTool("show_board", { content: report("First") }, { threadId: "thr_first" });
    await host.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: "thr_first", visibility: "hidden" }), lastAssistantText: "Published." });
    expect(await get(null)).toMatchObject({ shown: { content: report("First") }, behind: false, copy: null });
    expect(host.harness.sdk.callsTo("threads.fork")).toHaveLength(1);
    expect(host.harness.sdk.callsTo("threads.send")).toEqual([]);
  });

  it("ignores hidden, archived, empty and unfinished turns and defers a queued follow-up", async () => {
    const { host } = await start();
    const thread = makeThreadResponse({ id: ctx.threadId, status: "idle" });
    let latest = thread;
    host.harness.sdk.stub("threads.get", async () => latest);
    host.harness.sdk.stub("threads.fork", async () => ({ id: "thr_first" }));
    const turns = threadEvents(host);
    const idle = (fields: Partial<typeof thread> = {}) => host.harness.behavior.emitThreadEvent("thread.idle", { thread: { ...thread, ...fields }, lastAssistantText: "Done." });
    turns.empty();
    await idle();
    const pending = turns.begin();
    await idle();
    pending.end();
    await idle({ visibility: "hidden" });
    await idle({ archivedAt: 100 });
    expect(await host.bb.storage.kv.get("boardWork:thr_board")).toMatchObject({ behindAt: null });
    latest = { ...thread, archivedAt: 100 };
    await idle();
    latest = { ...thread, queuedMessageCount: 1 };
    turns.work();
    await idle({ queuedMessageCount: 1 });
    expect(host.harness.sdk.callsTo("threads.fork")).toHaveLength(0);
    latest = thread;
    turns.work();
    await idle();
    expect(host.harness.sdk.callsTo("threads.fork")).toHaveLength(1);
  });

  it("never sends a chat request when the automatic fork fails", async () => {
    const { host } = await start();
    const thread = makeThreadResponse({ id: ctx.threadId, status: "idle", parentThreadId: "thr_parent" });
    host.harness.sdk.stub("threads.get", async () => thread);
    host.harness.sdk.stub("threads.fork", async () => {
      throw new Error("fork refused");
    });
    threadEvents(host).work();
    await host.harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: "Done." });
    expect(host.harness.sdk.callsTo("threads.fork")).toHaveLength(1);
    expect(host.harness.sdk.callsTo("threads.send")).toEqual([]);
    expect(await host.harness.callRpc("board_look", { threadId: thread.id, explicit: false })).toEqual({ status: "not-copied" });
    expect(await host.harness.callRpc("board_start", { threadId: thread.id, force: false })).toMatchObject({ status: "failed" });
    expect(host.harness.sdk.callsTo("threads.send")).toEqual([]);
  });

  it("checks stored boards even if the agent didn't publish in the latest turn", async () => {
    const { host, show } = await start();
    const turns = threadEvents(host);
    const thread = makeThreadResponse({ id: ctx.threadId, status: "idle" });
    host.harness.sdk.stub("threads.get", async () => thread);
    await show({ content: report("Already here") });
    turns.work();
    await host.harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: "Done." });
    expect(host.harness.sdk.callsTo("threads.fork")).toHaveLength(0);
    expect(await host.harness.callRpc("board_get", { threadId: thread.id, id: null })).toMatchObject({ behind: true });
  });

  it("waits for a running copy to be restored on reload, even before agent configuration", async () => {
    const host = createFakePluginHost({ pluginId: "genui" });
    const thread = makeThreadResponse({ id: ctx.threadId, status: "idle" });
    await host.bb.storage.kv.set("copy:thr_restore", { at: Date.now(), sourceId: thread.id, purpose: "board" });
    const turns = threadEvents(host);
    let resume!: () => void;
    const delayed = new Promise<void>((resolve) => { resume = resolve; });
    host.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      if (threadId !== "thr_restore") return thread;
      await delayed;
      return makeThreadResponse({ id: threadId, status: "active", visibility: "hidden" });
    });
    await plugin(host.bb);
    turns.work();
    const idle = host.harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: "Done." });
    await new Promise((resolve) => setImmediate(resolve));
    resume();
    await idle;
    expect(await host.harness.callRpc("board_get", { threadId: thread.id, id: null })).toMatchObject({ copy: { purpose: "board" } });
    expect(host.harness.sdk.callsTo("threads.fork")).toHaveLength(0);
  });

  /** Later updates stay on demand, even after an earlier request that did not publish. */
  async function afterFirstRequest(host: ReturnType<typeof createFakePluginHost>) {
    await host.bb.storage.kv.set(`boardStart:${ctx.threadId}`, { at: Date.now() });
    return threadEvents(host);
  }

  it("after the first board, brings the board up to date when the user looks at it after work, one copy at a time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { host } = await start();
    const logs: string[] = [];
    host.bb.log.info = (message: string) => void logs.push(message);
    host.harness.registrations.agentConfigurationProvider!(session(ctx.threadId));
    const turns = await afterFirstRequest(host);
    let next = 0;
    host.harness.sdk.stub("threads.fork", async () => ({ id: `thr_copy0${++next}` }));
    host.harness.sdk.stub("threads.archive", async () => ({ ok: true }));
    host.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId }));
    const forks = () => host.harness.sdk.callsTo("threads.fork").length;
    const idle = (id: string, text: string | null = "Done.") =>
      host.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id }), lastAssistantText: text });
    const look = (explicit = false) => host.harness.callRpc("board_look", { threadId: ctx.threadId, explicit });
    const board = async () => (await host.harness.callRpc("board_get", { threadId: ctx.threadId, id: null })) as { copy: unknown; behind: boolean };

    // Nothing happened yet: a look copies nothing.
    expect(await look()).toEqual({ status: "current" });
    // A turn that did work: no copy, the board is marked out of date and the tab hears of it.
    turns.work();
    await idle(ctx.threadId);
    expect(forks()).toBe(0);
    expect(await board()).toMatchObject({ behind: true, copy: null });
    expect(host.harness.realtimeSignals).toContainEqual({ channel: "board-copy", payload: { threadId: ctx.threadId } });

    // The user looks: one copy, logged with why; a second look while it runs starts none.
    expect(await look()).toEqual({ status: "started" });
    expect(forks()).toBe(1);
    expect(logs).toContain(`copy: started board copy thr_copy01 of ${ctx.threadId} (reason: opened-board)`);
    expect(await look()).toEqual({ status: "running" });
    expect(forks()).toBe(1);
    expect(await board()).toMatchObject({ copy: { purpose: "board", since: expect.any(Number) } });

    // A turn that ends while the copy runs stays out of date after the copy said nothing changed.
    await vi.advanceTimersByTimeAsync(10_000);
    turns.work();
    await idle(ctx.threadId);
    await idle("thr_copy01", "Nothing changed.");
    expect(host.harness.sdk.callsTo("threads.archive").at(-1)?.[0]).toMatchObject({ threadId: "thr_copy01" });
    expect(host.harness.sdk.callsTo("threads.delete")).toEqual([]);
    expect(await board()).toMatchObject({ behind: true, copy: null });

    // Within ten minutes of the last copy a look waits; Update now does not.
    expect(await look()).toEqual({ status: "wait", retryInMs: expect.any(Number) });
    expect(forks()).toBe(1);
    expect(await look(true)).toEqual({ status: "started" });
    expect(logs).toContain(`copy: started board copy thr_copy02 of ${ctx.threadId} (reason: button)`);
    // A copy that ends without publishing or saying nothing changed leaves the work out of date.
    await vi.advanceTimersByTimeAsync(10_000);
    await idle("thr_copy02", "I could not read the board.");
    expect(await board()).toMatchObject({ behind: true });

    // A copy that publishes brings the board up to date: the next look copies nothing.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(await look()).toEqual({ status: "started" });
    const tool = host.harness.registrations.agentTools.find((candidate) => candidate.name === "show_board")!;
    const parsed = tool.parse({ content: report("updated") });
    if (!parsed.ok) throw new Error(parsed.error);
    await tool.execute(parsed.value, { ...ctx, threadId: "thr_copy03" });
    await vi.advanceTimersByTimeAsync(10_000);
    await idle("thr_copy03", "Updated the board.");
    expect(await board()).toMatchObject({ behind: false });
    expect(await look()).toEqual({ status: "current" });

    // An empty wake-up leaves the board up to date; a turn in which the agent published the board itself too.
    turns.empty();
    await idle(ctx.threadId);
    expect(await board()).toMatchObject({ behind: false });
    turns.work();
    turns.board();
    await idle(ctx.threadId);
    expect(await board()).toMatchObject({ behind: false });
    expect(forks()).toBe(3);

    // A hidden thread has no board work.
    await host.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: "thr_unread", visibility: "hidden" }), lastAssistantText: "Done." });
    expect(await host.bb.storage.kv.get("boardWork:thr_unread")).toBeUndefined();
  });

  it("keeps work a copy may not have seen: a turn still running when another was read, a failed read, a Status that says nothing changed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { host } = await start();
    host.harness.registrations.agentConfigurationProvider!(session(ctx.threadId));
    const turns = await afterFirstRequest(host);
    let next = 0;
    host.harness.sdk.stub("threads.fork", async () => ({ id: `thr_copy0${++next}` }));
    host.harness.sdk.stub("threads.archive", async () => ({ ok: true }));
    host.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId }));
    const idle = (id: string, text: string | null = "Done.") =>
      host.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id }), lastAssistantText: text });
    const behind = async () => ((await host.harness.callRpc("board_get", { threadId: ctx.threadId, id: null })) as { behind: boolean }).behind;

    // A turn that started while the last one was read is read when it ends, whatever it did meanwhile.
    turns.empty();
    const running = turns.begin();
    await idle(ctx.threadId);
    expect(await behind()).toBe(false);
    running.end();
    await idle(ctx.threadId);
    expect(await behind()).toBe(true);

    // A board copy runs; then a turn's events can't be read: the work is noted after the fork and stays.
    expect(await host.harness.callRpc("board_look", { threadId: ctx.threadId, explicit: false })).toEqual({ status: "started" });
    await vi.advanceTimersByTimeAsync(10_000);
    host.harness.sdk.stub("threads.events.list", async () => {
      throw new Error("HTTP 500");
    });
    await idle(ctx.threadId);
    await idle("thr_copy01", "Nothing changed.");
    expect(await behind()).toBe(true);

    // A Status whose report says nothing changed doesn't touch the board.
    await vi.advanceTimersByTimeAsync(10_000);
    await host.harness.callRpc("copy_run", { threadId: ctx.threadId, text: "Status", purpose: "status" });
    await vi.advanceTimersByTimeAsync(10_000);
    await idle("thr_copy02", "Nothing changed in CI; the deploy is blocked.");
    expect(await behind()).toBe(true);
  });

  it("ends a copy that went idle without a reply right after its fork, once it is still idle 5 seconds on", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { host } = await start();
    let next = 0;
    host.harness.sdk.stub("threads.fork", async () => ({ id: `thr_copy0${++next}` }));
    host.harness.sdk.stub("threads.archive", async () => ({ ok: true }));
    host.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "idle" }));
    // thr_copy02 finished a turn that only called tools; thr_copy01 has not run its request yet.
    host.harness.sdk.stub("threads.events.list", async ({ threadId, types }: { threadId: string; types?: string[] }) =>
      threadId === "thr_copy02" && types?.includes("turn/completed") === true ? [{ seq: 9, type: "turn/completed", data: {} }] : [],
    );
    const quickIdle = (id: string) => host.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id }), lastAssistantText: null });
    await host.harness.callRpc("copy_run", { threadId: ctx.threadId, text: "update", purpose: "board" });
    await host.harness.callRpc("copy_run", { threadId: ctx.threadId, text: "update", purpose: "board" });
    await quickIdle("thr_copy01");
    await quickIdle("thr_copy02");
    expect(host.harness.sdk.callsTo("threads.archive")).toEqual([]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(host.harness.sdk.callsTo("threads.archive").map(([args]) => (args as { threadId: string }).threadId)).toEqual(["thr_copy02"]);
    // The copy that has not run yet still counts as running.
    expect(await host.harness.callRpc("board_get", { threadId: ctx.threadId, id: null })).toMatchObject({ copy: { purpose: "board" } });
  });

  it("drops the report of a Status that went idle before its reply was known, when the thread answered meanwhile", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { host } = await start();
    host.harness.sdk.stub("threads.fork", async () => ({ id: "thr_status01" }));
    host.harness.sdk.stub("threads.archive", async () => ({ ok: true }));
    host.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "idle" }));
    const at = Date.now();
    host.harness.sdk.stub("threads.events.list", async ({ threadId, types }: { threadId: string; types?: string[] }) => {
      if (threadId === ctx.threadId) return [{ seq: 70, type: "turn/completed", data: {}, createdAt: at + 3_000 }];
      return types?.includes("turn/completed") === true
        ? [{ seq: 9, type: "turn/completed", data: {}, createdAt: at + 1_000 }]
        : [{ seq: 8, type: "item/completed", data: { item: { type: "agentMessage", text: "**Goal:** ship" } } }];
    });
    await host.harness.callRpc("copy_run", { threadId: ctx.threadId, text: "Status", purpose: "status" });
    await host.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: "thr_status01" }), lastAssistantText: null });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(host.harness.sdk.callsTo("threads.archive")).toHaveLength(1);
    expect(await host.bb.storage.kv.get(`copyReport:${ctx.threadId}`)).toBeUndefined();
  });

  it("reads the reply of a copy that went idle before its reply was known, so «Nothing changed» still clears", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { host } = await start();
    host.harness.registrations.agentConfigurationProvider!(session(ctx.threadId));
    const turns = await afterFirstRequest(host);
    turns.work();
    await host.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: ctx.threadId }), lastAssistantText: "Done." });
    vi.setSystemTime(Date.now() + 1_000);
    host.harness.sdk.stub("threads.fork", async () => ({ id: "thr_copy01" }));
    host.harness.sdk.stub("threads.archive", async () => ({ ok: true }));
    host.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "idle" }));
    expect(await host.harness.callRpc("board_look", { threadId: ctx.threadId, explicit: false })).toEqual({ status: "started" });
    host.harness.sdk.stub("threads.events.list", async ({ threadId, types }: { threadId: string; types?: string[] }) => {
      if (threadId !== "thr_copy01") return [];
      return types?.includes("turn/completed") === true
        ? [{ seq: 9, type: "turn/completed", data: {} }]
        : [{ seq: 8, type: "item/completed", data: { item: { type: "agentMessage", text: "Nothing changed." } } }];
    });
    await host.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: "thr_copy01" }), lastAssistantText: null });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(host.harness.sdk.callsTo("threads.archive")).toHaveLength(1);
    expect(await host.harness.callRpc("board_get", { threadId: ctx.threadId, id: null })).toMatchObject({ behind: false, copy: null });
  });

  it("reads a thread's first finished turn even when a newer one is still running", async () => {
    const { host } = await start();
    host.harness.registrations.agentConfigurationProvider!(session(ctx.threadId));
    const turns = await afterFirstRequest(host);
    turns.work();
    turns.begin();
    await host.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: ctx.threadId }), lastAssistantText: "Done." });
    expect(await host.harness.callRpc("board_get", { threadId: ctx.threadId, id: null })).toMatchObject({ behind: true });
  });

  it("reads a long finished turn whose start is a page back, behind a turn still running", async () => {
    const { host } = await start();
    host.harness.registrations.agentConfigurationProvider!(session(ctx.threadId));
    const turns = await afterFirstRequest(host);
    // The change is early in a turn of 150 items; the newest page holds only its thinking.
    turns.long([{ type: "fileChange" }, ...Array.from({ length: 150 }, () => ({ type: "reasoning" })), { type: "agentMessage", text: "" }]);
    turns.begin();
    await host.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: ctx.threadId }), lastAssistantText: "Done." });
    expect(await host.harness.callRpc("board_get", { threadId: ctx.threadId, id: null })).toMatchObject({ behind: true });
  });

  it("starts no second copy for a look that waited while the first copy started and ended", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { host } = await start();
    host.harness.registrations.agentConfigurationProvider!(session(ctx.threadId));
    const turns = await afterFirstRequest(host);
    turns.work();
    await host.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: ctx.threadId }), lastAssistantText: "Done." });
    host.harness.sdk.stub("threads.fork", async () => ({ id: "thr_copy01" }));
    host.harness.sdk.stub("threads.delete", async () => ({ ok: true }));
    // The second look's read of the thread is slow: the first copy starts and ends meanwhile.
    let release = () => {};
    let calls = 0;
    host.harness.sdk.stub("threads.get", ({ threadId }: { threadId: string }) =>
      ++calls === 2 ? new Promise((resolve) => (release = () => resolve(makeThreadResponse({ id: threadId })))) : Promise.resolve(makeThreadResponse({ id: threadId })),
    );
    const look = () => host.harness.callRpc("board_look", { threadId: ctx.threadId, explicit: false });
    vi.setSystemTime(Date.now() + 1_000);
    expect(await look()).toEqual({ status: "started" });
    // The copy has run past the 10 minutes between copies when the second look comes.
    vi.setSystemTime(Date.now() + 11 * 60_000);
    const second = look();
    await vi.waitFor(() => expect(calls).toBe(2));
    await host.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: "thr_copy01" }), lastAssistantText: "Nothing changed." });
    release();
    expect(await second).toEqual({ status: "current" });
    expect(host.harness.sdk.callsTo("threads.fork")).toHaveLength(1);
  });

  it("refuses a board copy's publish when a newer board came after the copy started", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { host, get } = await start();
    host.harness.registrations.agentConfigurationProvider!(session(ctx.threadId));
    const turns = await afterFirstRequest(host);
    turns.work();
    await host.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: ctx.threadId }), lastAssistantText: "Done." });
    host.harness.sdk.stub("threads.fork", async () => ({ id: "thr_copy01" }));
    host.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId }));
    expect(await host.harness.callRpc("board_look", { threadId: ctx.threadId, explicit: false })).toEqual({ status: "started" });
    const copySession = { ...session("thr_copy01"), pluginMetadata: { copyOf: ctx.threadId, purpose: "board" }, origin: { kind: "fork" as const, pluginId: "genui" } };
    host.harness.registrations.agentConfigurationProvider!(copySession);
    vi.advanceTimersByTime(1_000);
    // The thread's own agent publishes a board after the copy started.
    await host.harness.callAgentTool("show_board", { content: report("newer") }, { threadId: ctx.threadId });
    vi.advanceTimersByTime(1_000);
    const late = await host.harness.callAgentTool("show_board", { content: report("older") }, { threadId: "thr_copy01" });
    expect(JSON.stringify(late)).toContain("A newer board was published, or the thread was cleared, after this copy started; nothing was stored");
    const cli = await host.harness.runCli(["show-board", "b.md"], { threadId: "thr_copy01" });
    expect(cli.exitCode).toBe(1);
    expect((await get(null)).versions).toHaveLength(1);

    // A copy that published may publish again, until a newer board comes after its own.
    host.harness.sdk.stub("threads.fork", async () => ({ id: "thr_copy02" }));
    await host.harness.callRpc("board_look", { threadId: ctx.threadId, explicit: true });
    host.harness.registrations.agentConfigurationProvider!({ ...copySession, ...session("thr_copy02"), pluginMetadata: copySession.pluginMetadata, origin: copySession.origin });
    vi.advanceTimersByTime(1_000);
    expect(JSON.stringify(await host.harness.callAgentTool("show_board", { content: report("copy 2") }, { threadId: "thr_copy02" }))).toContain("On the status board as version");
    vi.advanceTimersByTime(1_000);
    expect(JSON.stringify(await host.harness.callAgentTool("show_board", { content: report("copy 2 again") }, { threadId: "thr_copy02" }))).toContain("On the status board as version");
    // The thread's own board in the same millisecond as the copy's last one is still newer.
    await host.harness.callAgentTool("show_board", { content: report("the thread's own") }, { threadId: ctx.threadId });
    expect(JSON.stringify(await host.harness.callAgentTool("show_board", { content: report("copy 2 late") }, { threadId: "thr_copy02" }))).toContain("nothing was stored");
    expect((await get(null)).versions).toHaveLength(4);
  });

  it("forks one copy for looks from several clients at once, and none for an archived thread or one that can't be forked", async () => {
    const { host } = await start();
    host.harness.registrations.agentConfigurationProvider!(session(ctx.threadId));
    const turns = await afterFirstRequest(host);
    let release = () => {};
    host.harness.sdk.stub("threads.fork", () => new Promise((resolve) => (release = () => resolve({ id: "thr_copy01" }))));
    const thread = { archivedAt: null as number | null };
    host.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, archivedAt: thread.archivedAt }));
    turns.work();
    await host.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: ctx.threadId }), lastAssistantText: "Done." });
    const look = () => host.harness.callRpc("board_look", { threadId: ctx.threadId, explicit: false });

    const first = look();
    const second = look();
    await vi.waitFor(() => expect(host.harness.sdk.callsTo("threads.fork")).toHaveLength(1));
    expect(await second).toEqual({ status: "running" });
    release();
    expect(await first).toEqual({ status: "started" });
    expect(host.harness.sdk.callsTo("threads.fork")).toHaveLength(1);

    // A Status started meanwhile is tracked beside the board copy, not over it.
    host.harness.sdk.stub("threads.fork", async () => ({ id: "thr_status01" }));
    await host.harness.callRpc("copy_run", { threadId: ctx.threadId, text: "Status", purpose: "status" });
    host.harness.sdk.stub("threads.archive", async () => ({ ok: true }));
    await host.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: "thr_status01" }), lastAssistantText: "**Goal:** ship" });
    expect(await look()).toEqual({ status: "running" });

    // A copy whose turn failed ends its loader and leaves the work to the next look; bb may retry
    // its turn, so it still writes to this thread's board and is put away when it ends.
    await host.harness.behavior.emitThreadEvent("thread.failed", { thread: makeThreadResponse({ id: "thr_copy01" }), error: "boom" });
    expect(await host.harness.callRpc("board_get", { threadId: ctx.threadId, id: null })).toMatchObject({ copy: null, behind: true });
    expect(host.harness.sdk.callsTo("threads.archive").map(([args]) => (args as { threadId: string }).threadId)).toEqual(["thr_status01"]);
    expect(await host.harness.callRpc("board_get", { threadId: "thr_copy01", id: null })).toMatchObject({ versions: [] });
    await host.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: "thr_copy01" }), lastAssistantText: "Updated the board." });
    expect(host.harness.sdk.callsTo("threads.archive").at(-1)?.[0]).toMatchObject({ threadId: "thr_copy01" });

    thread.archivedAt = 1;
    expect(await host.harness.callRpc("board_look", { threadId: ctx.threadId, explicit: true })).toEqual({ status: "archived" });
    host.harness.sdk.stub("threads.fork", async () => {
      throw new Error("provider does not support fork");
    });
    thread.archivedAt = null;
    expect(await host.harness.callRpc("board_look", { threadId: ctx.threadId, explicit: true })).toEqual({ status: "failed", message: "provider does not support fork" });
    expect(await look()).toEqual({ status: "not-copied" });
  });

  it("keeps a Status copy's report for Your next move until the thread's own agent replies", async () => {
    const { host } = await start();
    host.harness.sdk.stub("threads.fork", async () => ({ id: "thr_status01" }));
    host.harness.sdk.stub("threads.archive", async () => ({ ok: true }));
    const report = () => host.harness.callRpc("copy_report", { threadId: ctx.threadId });
    const idle = (id: string, text: string | null) => host.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id }), lastAssistantText: text });

    expect(await report()).toBeNull();
    await host.harness.callRpc("copy_run", { threadId: ctx.threadId, text: "Status", purpose: "status" });
    const text = '**Goal:** Ship\n\n```ui\nCard("Ship it?", [Button("shipit · merge"), Button("Wait")])\n```';
    await idle("thr_status01", text);
    expect(await report()).toEqual({ copyId: "thr_status01", at: expect.any(Number), text });
    expect(host.harness.sdk.callsTo("threads.archive").at(-1)?.[0]).toMatchObject({ threadId: "thr_status01" });
    const signals = host.harness.realtimeSignals.filter((signal) => signal.channel === "board-copy").length;

    await idle(ctx.threadId, "Merged.");
    expect(await report()).toBeNull();
    expect(host.harness.realtimeSignals.filter((signal) => signal.channel === "board-copy").length).toBeGreaterThan(signals);
  });

  it("turns the old design's planned updates into out-of-date marks across a reload, and knows the copies still running", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const host = createFakePluginHost({ pluginId: "genui" });
    await host.bb.storage.kv.set("boardDue:thr_kept", { at: Date.now() + 60_000 });
    await host.bb.storage.kv.set("copy:thr_copy09", { sourceId: "thr_busy", purpose: "board", at: Date.now() });
    // Copies that ended while the plugin was away: one finished its turn (put away now), one failed (not running).
    await host.bb.storage.kv.set("copy:thr_copy08", { sourceId: "thr_done", purpose: "board", at: Date.now() });
    await host.bb.storage.kv.set("copy:thr_copy07", { sourceId: "thr_dead", purpose: "board", at: Date.now() });
    // A Status that ended long ago: its report still reaches the thread, and it is put away.
    await host.bb.storage.kv.set("copy:thr_copy06", { sourceId: "thr_asked", purpose: "status", at: Date.now() - 2 * 60 * 60_000 });
    // A Status whose thread replied after it ended: its report no longer asks.
    await host.bb.storage.kv.set("copy:thr_copy05", { sourceId: "thr_answered", purpose: "status", at: Date.now() - 2 * 60 * 60_000 });
    // A copy whose request has yet to run: it counts as running.
    await host.bb.storage.kv.set("copy:thr_copy04", { sourceId: "thr_waiting", purpose: "board", at: Date.now() });
    const status = { thr_copy09: "active", thr_copy08: "idle", thr_copy07: "error", thr_copy06: "idle", thr_copy05: "idle", thr_copy04: "idle" } as Record<string, string>;
    host.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) =>
      makeThreadResponse({ id: threadId, ...(status[threadId] === undefined ? {} : { status: status[threadId] as "idle" }) }),
    );
    host.harness.sdk.stub("threads.events.list", async ({ threadId, types }: { threadId: string; types?: string[] }) => {
      if (threadId === "thr_answered") return [{ seq: 50, type: "turn/completed", data: {}, createdAt: Date.now() - 60 * 60_000 }];
      if (threadId !== "thr_copy08" && threadId !== "thr_copy06" && threadId !== "thr_copy05") return [];
      if (types?.includes("turn/completed")) return [{ seq: 9, type: "turn/completed", data: {}, createdAt: Date.now() - 90 * 60_000 }];
      return [{ seq: 8, type: "item/completed", data: { item: { type: "agentMessage", text: "**Goal:** ship" } } }];
    });
    host.harness.sdk.stub("threads.archive", async () => ({ ok: true }));
    await plugin(host.bb);
    host.harness.sdk.stub("threads.fork", async () => ({ id: "thr_copy01" }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(host.harness.sdk.callsTo("threads.fork")).toEqual([]);
    expect(await host.bb.storage.kv.list("boardDue:")).toEqual([]);
    expect(await host.harness.callRpc("board_get", { threadId: "thr_kept", id: null })).toMatchObject({ behind: true });
    expect(await host.harness.callRpc("board_get", { threadId: "thr_busy", id: null })).toMatchObject({ copy: { purpose: "board", expiresInMs: 30 * 60_000 - 60_000 } });
    expect(await host.harness.callRpc("board_get", { threadId: "thr_done", id: null })).toMatchObject({ copy: null });
    expect(await host.harness.callRpc("board_get", { threadId: "thr_dead", id: null })).toMatchObject({ copy: null });
    expect(host.harness.sdk.callsTo("threads.delete")).toEqual([]);
    expect(host.harness.sdk.callsTo("threads.archive").map(([args]) => (args as { threadId: string }).threadId).sort()).toEqual(["thr_copy05", "thr_copy06", "thr_copy08"]);
    expect(await host.bb.storage.kv.get("copyReport:thr_asked")).toMatchObject({ copyId: "thr_copy06", text: "**Goal:** ship" });
    expect(await host.bb.storage.kv.get("copyReport:thr_answered")).toBeUndefined();
    expect(await host.harness.callRpc("board_get", { threadId: "thr_waiting", id: null })).toMatchObject({ copy: { purpose: "board" } });
    expect((await host.bb.storage.kv.list("copy:")).sort()).toEqual(["copy:thr_copy04", "copy:thr_copy07", "copy:thr_copy09"]);
    await host.bb.storage.kv.set("boardWork:thr_busy", { checkedSeq: 3, behindAt: Date.now() });
    expect(await host.harness.callRpc("board_look", { threadId: "thr_busy", explicit: false })).toEqual({ status: "running" });
    expect(await host.harness.callRpc("board_look", { threadId: "thr_kept", explicit: false })).toEqual({ status: "started" });
  });

  it("puts what a copy publishes on the board of the thread it copies", async () => {
    const { host, get } = await start();
    const configure = host.harness.registrations.agentConfigurationProvider!;
    const copySession = { ...session("thr_copy01"), pluginMetadata: { copyOf: ctx.threadId, purpose: "ultra" }, origin: { kind: "fork" as const, pluginId: "genui" } };
    const configured = configure(copySession);
    expect(configured.tools).toContain("show_board");
    // A copy is not a thread a person reads: it is told it is a copy, and gets no board of its own.
    const copyText = host.harness.registrations.instructionProvider!({ threadId: "thr_copy01", projectId: ctx.projectId });
    expect(copyText).toContain(`You are a hidden copy of thread ${ctx.threadId}`);
    expect(copyText).not.toContain("This thread's status board");

    const result = await host.harness.callAgentTool("show_board", { content: report("from the copy"), kind: "ultrastatus" }, { threadId: "thr_copy01" });
    expect(JSON.stringify(result)).toContain("an Ultrastatus");
    expect((await get(null)).versions).toHaveLength(1);
    expect(await host.harness.callRpc("board_get", { threadId: "thr_copy01", id: null })).toEqual({ versions: [], shown: null, clearedAt: null, copy: null, behind: false });

    const cli = await host.harness.runCli(["board"], { threadId: "thr_copy01" });
    expect(cli.stdout).toContain("from the copy");

    // Metadata anyone can write never points a copy at something that is not a thread id.
    expect(configure({ ...session("thr_copy02"), pluginMetadata: { copyOf: "../etc" }, origin: { kind: "fork" as const, pluginId: "genui" } }).tools).toEqual([]);
    expect(host.harness.registrations.instructionProvider!({ threadId: "thr_copy02", projectId: ctx.projectId })).toBeNull();
  });

  it("gives every board the plain-words layout, with the tool and without it", async () => {
    const { host } = await start();
    const tool = host.harness.registrations.agentTools.find((candidate) => candidate.name === "show_board");
    expect(tool?.instructions).toContain("**What I need from you:**");
    const help = await host.harness.runCli(["show-board", "--help"], { threadId: ctx.threadId });
    expect(`${help.stdout}${help.stderr}`).toContain("**What I need from you:**");
    // The bug tracker reaches both too: Gemini threads read the help, others the tool.
    expect(tool?.instructions).toContain("**Bug tracker.**");
    expect(`${help.stdout}${help.stderr}`).toContain("**Bug tracker.**");
  });

  it("remembers the threads with a board, and those it can't copy, when it starts again", async () => {
    const host = createFakePluginHost({ pluginId: "genui" });
    await host.bb.storage.kv.set("board:thr_kept", [{ id: "a", board: "a", title: "Launch", at: 1 }]);
    await host.bb.storage.kv.set("board:thr_kept:a", { content: report("first") });
    await host.bb.storage.kv.set("noCopy:thr_kept", { at: Date.now() });
    await plugin(host.bb);
    await new Promise((resolve) => setTimeout(resolve, 0));
    host.harness.registrations.agentConfigurationProvider!(session("thr_kept"));
    expect(host.harness.registrations.instructionProvider!({ threadId: "thr_kept", projectId: ctx.projectId })).toContain("This thread has a status board");
  });

  describe("after the thread's context is cleared", () => {
    /** The thread's events as BB lists them: its chat messages, and its clears for the clear lookup. */
    function events(host: Awaited<ReturnType<typeof start>>["host"]) {
      const listed = {
        messages: [{ seq: 4, type: "item/completed", data: { item: { type: "agentMessage" } } }] as { seq: number; type: string; data?: unknown }[],
        clears: [] as { seq: number; type: string; createdAt: number; data: unknown }[],
      };
      host.harness.sdk.stub("threads.events.list", async ({ types }: { types?: readonly string[] }) =>
        types?.includes("thread/context/cleared") === true ? listed.clears : listed.messages,
      );
      return listed;
    }
    const clearAt = (at: number, seq = 10) => ({ seq, type: "thread/context/cleared", createdAt: at, data: { providerThreadId: "p" } });

    it("starts a new board on the next update, says the old one is from before the clear, and keeps it by id", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1_000_000);
      const { show, get, host } = await start();
      const listed = events(host);
      await show({ content: report("before"), title: "Launch" });
      await show({ content: report("still before") });
      const old = (await get(null)).versions;
      expect((await get(null)).clearedAt).toBeNull();

      vi.setSystemTime(2_000_000);
      listed.clears.push(clearAt(2_000_000));
      expect(host.harness.sdk.callsTo("threads.events.list").length).toBeGreaterThan(0);
      const cleared = await get(null);
      expect(cleared.clearedAt).toBe(2_000_000);
      expect(cleared.shown?.id).toBe(old[1]!.id);
      expect(host.harness.sdk.callsTo("threads.events.list").at(-1)?.[0]).toMatchObject({
        threadId: ctx.threadId,
        order: "desc",
        limit: "1",
        types: ["thread/context/cleared"],
      });

      const cli = await host.harness.runCli(["board"], { threadId: ctx.threadId });
      expect(cli.exitCode).toBe(1);
      expect(cli.stderr).toContain("This thread was cleared after its last board; no board since. Make a new one from the work since the clear.");
      expect(cli.stderr).toContain(`bb genui board --version ${old[1]!.id}`);
      expect(cli.stdout ?? "").not.toContain(report("still before"));
      const earlier = await host.harness.runCli(["board", "--version", old[1]!.id], { threadId: ctx.threadId });
      expect(earlier.exitCode).toBe(0);
      expect(earlier.stdout).toContain(report("still before"));

      vi.setSystemTime(2_000_500);
      const fresh = await show({ content: report("since the clear") });
      expect(fresh.text).toContain("version 1 of «Status»");
      const after = await get(null);
      expect(after.clearedAt).toBeNull();
      expect(after.versions.map(({ board }) => board)).toEqual([old[0]!.id, old[0]!.id, after.versions[2]!.id]);
      expect((await host.harness.runCli(["board"], { threadId: ctx.threadId })).stdout).toContain(report("since the clear"));
      // The next update joins the new board.
      expect((await show({ content: report("later") })).text).toContain("version 2 of «Status»");
    });

    it("publishes as before when the clear can't be read", async () => {
      const { show, get, host } = await start();
      await show({ content: report("first"), title: "Launch" });
      host.harness.sdk.stub("threads.events.list", async () => {
        throw new Error("HTTP 500");
      });
      expect((await show({ content: report("second") })).text).toContain("version 2 of «Launch»");
      expect((await get(null)).clearedAt).toBeNull();
    });

    it("tells a thread that keeps its own board to make a new one, once it has read the clear", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1_000_000);
      const { show, get, host } = await start();
      const listed = events(host);
      host.harness.sdk.stub("threads.fork", async () => {
        throw new Error("provider does not support fork");
      });
      await host.harness.callRpc("copy_run", { threadId: ctx.threadId, text: "Status", purpose: "status" });
      host.harness.registrations.agentConfigurationProvider!(session(ctx.threadId));
      const instructions = () => host.harness.registrations.instructionProvider!({ threadId: ctx.threadId, projectId: ctx.projectId });
      await show({ content: report("before"), title: "Launch" });
      expect(instructions()).toContain("This thread has a status board");

      vi.setSystemTime(2_000_000);
      listed.clears.push(clearAt(2_000_000));
      await get(null);
      expect(instructions()).toContain("This thread's context was cleared after its last board");
      expect(instructions()).not.toContain("This thread has a status board");

      await show({ content: report("since") });
      expect(instructions()).toContain("This thread has a status board");
    });

    it("asks for a new board once the thread has a message since the clear, and once per clear", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1_000_000);
      const { show, host } = await start();
      const listed = events(host);
      const thread = { status: "idle", archivedAt: null as number | null };
      host.harness.sdk.stub("threads.get", async () => thread);
      host.harness.sdk.stub("threads.send", async () => undefined);
      host.harness.sdk.stub("threads.fork", async () => {
        throw new Error("provider does not support fork");
      });
      await host.harness.callRpc("copy_run", { threadId: ctx.threadId, text: "Status", purpose: "status" });
      const begin = (force = false) => host.harness.callRpc("board_start", { threadId: ctx.threadId, force });
      await show({ content: report("before"), title: "Launch" });
      expect(await begin()).toEqual({ status: "has-board" });

      vi.setSystemTime(2_000_000);
      listed.clears.push(clearAt(2_000_000, 10));
      // No message since the clear: nothing to make a board of yet.
      expect(await begin()).toEqual({ status: "no-history" });
      listed.messages.unshift({ seq: 12, type: "client/turn/requested", data: {} });
      expect(await begin()).toEqual({ status: "asked" });
      expect(host.harness.sdk.callsTo("threads.send").at(-1)?.[0]).toMatchObject({
        threadId: ctx.threadId,
        input: [{ type: "text", text: expect.stringContaining("[status board] This thread's context was cleared after its last board") }],
      });
      expect(await begin()).toEqual({ status: "already-asked" });

      // Another clear before a new board: asked once more.
      vi.setSystemTime(3_000_000);
      listed.clears.unshift(clearAt(3_000_000, 20));
      listed.messages.unshift({ seq: 22, type: "client/turn/requested", data: {} });
      expect(await begin()).toEqual({ status: "asked" });
      expect(host.harness.sdk.callsTo("threads.send")).toHaveLength(2);
    });
  });

  it("starts another board on mode «new» and leaves the old one in the history", async () => {
    const { show, get } = await start();
    await show({ content: report("first"), title: "Launch" });
    const fresh = await show({ content: report("again"), mode: "new" });
    expect(fresh.text).toContain("version 1 of «Status»");
    const { versions } = await get(null);
    expect(versions).toHaveLength(2);
    expect(versions[1]?.board).toBe(versions[1]?.id);
    expect(versions[0]?.board).toBe(versions[0]?.id);
  });

  it("stores nothing when a block fails its check", async () => {
    const { show, get, host } = await start();
    const broken = await show({ content: ["Text first.", "```ui", 'Card("Open", [', "```"].join("\n") });
    expect(broken.isError).toBe(true);
    expect(broken.text).toContain("Nothing was stored");
    expect(broken.text).toContain("ui block 1");
    expect(await get(null)).toEqual({ versions: [], shown: null, clearedAt: null, copy: null, behind: false });
    expect(host.harness.realtimeSignals).toEqual([]);
  });

  it("is only another thread's board when asked for that thread", async () => {
    const { show, host } = await start();
    await show({ content: report("first") });
    expect(await host.harness.callRpc("board_get", { threadId: "thr_other", id: null })).toEqual({ versions: [], shown: null, clearedAt: null, copy: null, behind: false });
  });
});
