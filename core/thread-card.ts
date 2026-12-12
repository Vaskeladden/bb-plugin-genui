// The thread card: a card about the thread that another plugin provides and
// the Status board shows at its top (ui/ThreadCard.tsx). genui owns the
// contract and knows nothing of what the card is about: any plugin may
// register `thread-card.v1.get` with `experimental_discoverable: true` and
// `tags: () => ["thread-card"]`, and invalidate the tag when its data changes.
// A change to the card's shape is a new version (`thread-card.v2.get`).
import type { defineRpcContract as sdkDefineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const THREAD_CARD_METHOD = "thread-card.v1.get";
export const THREAD_CARD_TAG = "thread-card";

/** A link, or only its label when url is null. */
const threadCardLink = z.object({ label: z.string(), url: z.string().nullable() });

export const threadCardSchema = z.object({
  /** A short id, shown in mono (e.g. "B530"). */
  label: z.string(),
  /** What the card is about (e.g. "Bug"). */
  kind: z.string(),
  title: z.string(),
  /** color: a CSS colour drawn as the chip's background; title: its tooltip. */
  chips: z.array(z.object({ text: z.string(), color: z.string().nullable(), title: z.string().nullable() })),
  /** Header links, opened in a new tab. */
  links: z.array(threadCardLink),
  sections: z.array(
    z.object({
      heading: z.string(),
      text: z.string(),
      /** Muted; may contain line breaks. */
      note: z.string(),
      /** A checklist, drawn as ☐ lines. */
      list: z.array(z.string()),
      links: z.array(threadCardLink),
      /** Drawn as an amber callout across the card. */
      attention: z.boolean(),
    }),
  ),
});

export type ThreadCard = z.infer<typeof threadCardSchema>;
export type ThreadCardLink = z.infer<typeof threadCardLink>;

// The Status board's frontend bundles this file, and a Git install has no
// devDependencies, so the SDK's root entry is a type-only import here. Its
// defineRpcContract returns its argument; this is the same function.
const defineRpcContract = ((contract: unknown) => contract) as typeof sdkDefineRpcContract;

export const threadCardContract = defineRpcContract({
  [THREAD_CARD_METHOD]: {
    input: z.object({ threadId: z.string() }),
    output: threadCardSchema.nullable(),
    tags: () => [THREAD_CARD_TAG],
  },
});
