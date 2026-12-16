import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { ballotSource } from "./core/ballot";
import { BALLOT_TEXT } from "./core/ballotText";

const submission = z.object({ form: z.string(), attempt: z.string() });
const SETTLING_MS = 10_000;
const reservation = z.object({ attempt: z.string(), at: z.number(), after: z.number() });

/** BB serializes dispatch decisions across clients. Reserve the form here,
 * before handoff, not in a browser tab. Only store a cursor and attempt,
 * never the user's answers. A turn change may replay the same decision. */
export function guardBallots(bb: BbPluginApi): void {
  bb.experimental_hooks.on("message.dispatch", async ({ experimental_submission: meta, thread, queuedMessages }) => {
    if (meta?.pluginId !== "genui" || queuedMessages.length) return { action: "proceed" };
    const parsed = submission.safeParse(meta.data);
    if (!parsed.success) return { action: "proceed" };
    const { form, attempt } = parsed.data;
    const threadId = thread.id;
    const key = `ballot:${threadId}:${form}`;
    const prior = reservation.safeParse(await bb.storage.kv.get(key)).data;
    if (prior) {
      // Cover the interval between the decision and the append. A failed
      // handoff without a queue entry or request must be retryable.
      if (prior.attempt !== attempt && Date.now() - prior.at < SETTLING_MS) {
        return { action: "reject", message: "This form is already being sent." };
      }
      // Match any block in the same message, even if another view changed the picks.
      const source = ballotSource(form, null).replace(/\?$/, "");
      const prefixes = Object.values(BALLOT_TEXT).map(({ answerTo }) => `${answerTo} ${source}`);
      const matches = (text: string) => text.split("\n").some((line) => prefixes.some((prefix) => line.startsWith(prefix)));
      const queued = await bb.sdk.threads.queuedMessages.list({ threadId });
      const events = await bb.sdk.threads.events.list({
        threadId, types: ["client/turn/requested", "client/turn/rejected"], afterSeq: String(prior.after), order: "asc", limit: "100",
      });
      const rejected = new Set(events.flatMap((event) => event.type === "client/turn/rejected" ? [event.data.requestId] : []));
      if (queued.some((row) => row.content.some((part) => part.type === "text" && matches(part.text)))
        || events.some((event) => event.type === "client/turn/requested" && !rejected.has(event.data.requestId)
          && event.data.input.some((part) => part.type === "text" && matches(part.text)))) {
        return { action: "reject", message: "An answer to this form was already sent." };
      }
      if (events.length === 100) return { action: "reject", message: "This form is out of date." };
    }
    // Never move the cursor past an answer that arrived during reconciliation.
    const after = prior?.after ?? (await bb.sdk.threads.events.list({
      threadId, types: ["client/turn/requested"], order: "desc", limit: "1",
    }))[0]?.seq ?? 0;
    await bb.storage.kv.set(key, { attempt, at: Date.now(), after });
    return { action: "proceed" };
  });
}
