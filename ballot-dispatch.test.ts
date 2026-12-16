import { createFakePluginHost, makeMessageDispatchHookContext } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { guardBallots } from "./ballot-dispatch";

function start() {
  const { bb, harness } = createFakePluginHost({ pluginId: "genui" });
  guardBallots(bb);
  const dispatch = harness.registrations.hooks["message.dispatch"]!;
  const ctx = makeMessageDispatchHookContext();
  const send = (attempt: string) => dispatch({
    ...ctx,
    experimental_submission: { pluginId: "genui", data: { form: "row|item:turn-i7", attempt } },
  });
  harness.sdk.stub("threads.events.list", async () => []);
  harness.sdk.stub("threads.queuedMessages.list", async () => []);
  return { harness, send, dispatch, ctx };
}

describe("a ballot across browser sessions", () => {
  afterEach(() => vi.useRealTimers());

  it("lets BB change turns during dispatch but rejects a competing click", async () => {
    const { send, dispatch, ctx } = start();
    expect(await send("phone")).toMatchObject({ action: "proceed" });
    expect(await send("phone")).toMatchObject({ action: "proceed" });
    expect(await send("desktop")).toMatchObject({ action: "reject" });
    expect(await dispatch(ctx)).toMatchObject({ action: "proceed" });
  });

  it("checks the queue and history after a lost acknowledgement, even if the picks change", async () => {
    vi.useFakeTimers();
    const { harness, send } = start();
    expect(await send("phone")).toMatchObject({ action: "proceed" });
    vi.advanceTimersByTime(60_000);
    const input = [{ type: "text", text: "Valg: Ja\nSvar på skjema turn-i7#1" }];
    harness.sdk.stub("threads.queuedMessages.list", async () => [{ content: input }]);
    expect(await send("again")).toMatchObject({ action: "reject" });
    harness.sdk.stub("threads.queuedMessages.list", async () => []);
    harness.sdk.stub("threads.events.list", async () => [{ type: "client/turn/requested", data: { input } }]);
    expect(await send("again")).toMatchObject({ action: "reject" });
  });

  it("allows retry only after the matching request was rejected", async () => {
    vi.useFakeTimers();
    const { harness, send } = start();
    await send("phone");
    vi.advanceTimersByTime(60_000);
    const input = [{ type: "text", text: "Choice: Yes\nAnswer to form turn-i7#1" }];
    const request = { type: "client/turn/requested", data: { requestId: "one", input } };
    const rejected = (requestId: string) => ({ type: "client/turn/rejected", data: { requestId } });
    harness.sdk.stub("threads.events.list", async () => [request, rejected("two")]);
    expect(await send("again")).toMatchObject({ action: "reject" });
    harness.sdk.stub("threads.events.list", async () => [request, rejected("one")]);
    expect(await send("again")).toMatchObject({ action: "proceed" });
  });

  it("allows retry after a failure before BB accepted anything", async () => {
    vi.useFakeTimers();
    const { send } = start();
    await send("offline");
    vi.advanceTimersByTime(60_000);
    expect(await send("again")).toMatchObject({ action: "proceed" });
  });
});
