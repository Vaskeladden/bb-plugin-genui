import type { PluginBrowserBbSdk } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";

/** Keep the user as the author. BB's auto mode joins a running turn or
 * starts one, including when the turn ends during dispatch. Never resend
 * just because delivery was queued or the acknowledgement was lost. */
export async function sendToThread(sdk: PluginBrowserBbSdk, threadId: string, text: string, form?: string): Promise<void> {
  const result = await sdk.threads.send({
    threadId,
    input: [{ type: "text", text, mentions: [] }],
    mode: form === undefined ? "queue-if-active" : "auto",
    ...(form === undefined ? {} : {
      pluginSubmission: { pluginId: "genui", data: { form, attempt: crypto.getRandomValues(new Uint32Array(4)).join("-") } },
    }),
  });
  if (form !== undefined && result?.delivery === "queued") {
    toast.success(text.includes("\nSvar på skjema ") ? "Svaret er i kø. Agenten leser det når køen går videre." : "Answer queued. The agent will read it when the queue resumes.");
  }
}
