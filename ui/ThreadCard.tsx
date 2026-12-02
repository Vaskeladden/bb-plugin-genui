// The thread card at the top of the Status board: what another plugin says
// about the thread (core/thread-card.ts), read live through bb's shared query
// cache, so it refreshes when the provider invalidates the "thread-card" tag.
// The first provider bb discovers (by plugin id) supplies it. The card draws
// nothing while it loads, when no plugin provides one, on an error before any
// good read (a failed refresh keeps the last good card), on null
// and on an answer that doesn't fit the contract: it never stands in the way
// of the board.
import { useEffect, useMemo, useState, type ReactElement } from "react";
import { experimental_useRpcQuery, useSdk } from "@get-bb/plugin-sdk/app";
import { cn } from "@/lib/utils";
import { THREAD_CARD_METHOD, threadCardContract, threadCardSchema, type ThreadCard as Card, type ThreadCardLink } from "../core/thread-card";

type Sdk = ReturnType<typeof useSdk>;

/** The provider found on this page load; null until one is found, so an empty or failed discovery runs again on the next mount. */
let discovery: Promise<string | null> | null = null;

/** The provider once found, so a remount (the window coming back) draws the card at once instead of after discovery. */
let foundProvider: string | null = null;

/** For tests: forget the provider found. */
export function resetThreadCardDiscovery(): void {
  discovery = null;
  foundProvider = null;
}

function discoverProvider(sdk: Sdk): Promise<string | null> {
  if (discovery !== null) return discovery;
  const found = (async () => {
    const methods = await sdk.plugins.experimental_discoverRpc({ method: THREAD_CARD_METHOD });
    const ids = methods.filter((method) => method.method === THREAD_CARD_METHOD).map((method) => method.pluginId);
    return ids.sort()[0] ?? null;
  })().catch(() => null);
  discovery = found;
  void found.then((pluginId) => {
    if (pluginId !== null) foundProvider = pluginId;
    else if (discovery === found) discovery = null;
  });
  return found;
}

export function ThreadCard({ threadId }: { threadId: string }): ReactElement | null {
  const sdk = useSdk();
  const [pluginId, setPluginId] = useState<string | null>(() => foundProvider);
  useEffect(() => {
    let live = true;
    void discoverProvider(sdk).then((found) => {
      if (live) setPluginId(found);
    });
    return () => {
      live = false;
    };
    // Discover once per mount: a provider that turns up later shows on the next mount.
  }, []);
  if (pluginId === null) return null;
  return <ThreadCardRead pluginId={pluginId} threadId={threadId} />;
}

function ThreadCardRead({ pluginId, threadId }: { pluginId: string; threadId: string }): ReactElement | null {
  const query = experimental_useRpcQuery({ contract: threadCardContract, pluginId, method: THREAD_CARD_METHOD, input: { threadId } });
  const card = useMemo(() => {
    if (query.data === undefined || query.data === null) return null;
    const parsed = threadCardSchema.safeParse(query.data);
    return parsed.success ? parsed.data : null;
  }, [query.data]);
  // bb keeps the last good answer through a failed refresh, so only an error before any good read hides the card.
  if (card === null) return null;
  return <CardView card={card} />;
}

const LINK = "inline-flex min-h-10 items-center text-xs text-foreground underline underline-offset-2 hover:text-muted-foreground";
const CHIP = "rounded bg-state-hover px-1.5 text-xs text-foreground";

function CardView({ card }: { card: Card }): ReactElement {
  return (
    <section aria-label={`${card.kind} ${card.label}`} data-thread-card="" className="mb-3 rounded-lg border border-border p-3 text-foreground [overflow-wrap:anywhere]">
      <p className="m-0 text-xs text-muted-foreground">
        <span className="font-mono">{card.label}</span> {card.kind}
      </p>
      <h2 className="m-0 mt-0.5 line-clamp-2 text-sm font-semibold">{card.title}</h2>
      {(card.chips.length > 0 || card.links.length > 0) && (
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0">
          {card.chips.map((chip, index) => (
            <span
              key={`chip-${index}`}
              data-chip=""
              title={chip.title ?? undefined}
              className={CHIP}
              style={chip.color === null ? undefined : { backgroundColor: `color-mix(in srgb, ${chip.color} 20%, transparent)` }}
            >
              {chip.text}
            </span>
          ))}
          {card.links.map((link, index) => (
            <CardLink key={`link-${index}`} link={link} />
          ))}
        </div>
      )}
      {card.sections.length > 0 && (
        <div className="mt-2 grid grid-cols-1 gap-3 @xl:grid-cols-2">
          {card.sections.map((section, index) => (
            <div
              key={`section-${index}`}
              data-section=""
              data-attention={section.attention ? "" : undefined}
              className={cn("min-w-0", section.attention && "rounded-lg border border-amber-500/50 bg-amber-500/10 p-2.5 @xl:col-span-2")}
            >
              <h3 className={cn("m-0 text-[11px] font-semibold uppercase tracking-wide", section.attention ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground")}>
                {section.heading}
              </h3>
              {section.text !== "" && <p className="m-0 mt-0.5 text-sm">{section.text}</p>}
              {section.note !== "" && <p className="m-0 mt-0.5 whitespace-pre-line text-xs text-muted-foreground">{section.note}</p>}
              {section.list.length > 0 && (
                <ul className="m-0 mt-1 list-none p-0 text-sm">
                  {section.list.map((item, itemIndex) => (
                    <li key={`item-${itemIndex}`} className="flex gap-1.5">
                      <span aria-hidden="true">☐</span>
                      <span className="min-w-0">{item}</span>
                    </li>
                  ))}
                </ul>
              )}
              {section.links.length > 0 && (
                <div className="mt-1 flex flex-wrap items-center gap-x-2">
                  {section.links.map((link, linkIndex) => (
                    <CardLink key={`link-${linkIndex}`} link={link} />
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/** A link opens in a new tab; one without an address is a plain chip. */
function CardLink({ link }: { link: ThreadCardLink }): ReactElement {
  if (link.url === null) {
    return (
      <span data-chip="" className={CHIP}>
        {link.label}
      </span>
    );
  }
  return (
    <a href={link.url} target="_blank" rel="noreferrer" className={LINK}>
      {link.label}
    </a>
  );
}
