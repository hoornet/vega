import { NDKEvent, NDKFilter, NDKKind, NDKRelay, NDKRelaySet, nip19 } from "@nostr-dev-kit/ndk";
import { getNDK, fetchWithTimeout, fetchFromRelay, heardFromNetwork, withTimeout, isOutboxRelaysEnabled, FEED_TIMEOUT, SINGLE_TIMEOUT, publishToNetwork } from "./core";
import { fetchUserRelayList } from "./relays";
import { relaysToAsk } from "./lists";
import { recordFetchOutcome } from "./fetchTotals";
import { signerFor, signAs } from "./signer";

export interface ArticleFields {
  title: string;
  content: string;
  summary?: string;
  image?: string;
  tags?: string[];
  /** Of the article this replaces. Without it a new address is minted and the article is a new one. */
  dTag?: string;
  /** When it was first published, kept across edits. */
  publishedAt?: number;
  /** Who wrote the article this replaces: an update goes out as that account or not at all. */
  author?: string;
}

/**
 * Why an update cannot be published as `pubkey`, or null when it can. A new
 * article belongs to whoever publishes it, but an update replaces an article,
 * and only the account that wrote it may do that. An edit draft from before
 * December 2026 does not say whose article it is, so it is not published
 * until Edit on the article says so; until then "Publish update" signed as
 * whichever account was on screen.
 */
export function editRefusal(fields: Pick<ArticleFields, "dTag" | "author">, pubkey: string): "other-account" | "unknown-account" | null {
  if (!fields.dTag) return null;
  if (!fields.author) return "unknown-account";
  return fields.author === pubkey ? null : "other-account";
}

/** The address a new article gets: the title as a slug, made unique by the time. */
export function articleSlug(title: string, nowMs: number): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60) + "-" + nowMs;
}

/**
 * The tags of a kind 30023 for these fields. An edit keeps the `d` tag and
 * the first `published_at`, so relays replace the article (NIP-23 is
 * replaceable for this) instead of keeping a second one beside it; until
 * October 2026 every publish minted a new address and a typo meant a duplicate.
 */
export function articleTags(fields: ArticleFields, nowMs: number): string[][] {
  const tags: string[][] = [
    ["d", fields.dTag || articleSlug(fields.title, nowMs)],
    ["title", fields.title],
    ["published_at", String(fields.publishedAt || Math.floor(nowMs / 1000))],
  ];
  if (fields.summary) tags.push(["summary", fields.summary]);
  if (fields.image) tags.push(["image", fields.image]);
  for (const t of fields.tags ?? []) tags.push(["t", t]);
  return tags;
}

/** An unsigned event with these fields, for a card or a reader to show before publishing. */
export function previewArticleEvent(fields: ArticleFields, pubkey: string): NDKEvent {
  const event = new NDKEvent(getNDK());
  event.kind = 30023;
  event.pubkey = pubkey;
  event.content = fields.content;
  event.created_at = Math.floor(Date.now() / 1000);
  event.tags = articleTags(fields, Date.now());
  return event;
}

/**
 * Publish an article as `pubkey`, the account on screen when Publish was
 * pressed: signed with that account's key and with that very signer, or not at
 * all. Drafts belong to no account, and until December 2026 an article was
 * signed with whatever key NDK held.
 */
export async function publishArticle(fields: ArticleFields, pubkey: string): Promise<{ relayCount: number; event: NDKEvent }> {
  const refusal = editRefusal(fields, pubkey);
  if (refusal === "other-account") throw new Error("this is an update to another account's article");
  if (refusal === "unknown-account") throw new Error("Vega does not know which account wrote this article");
  const signer = await signerFor(pubkey);
  if (!signer) throw new Error("Vega does not have this account's key");
  const event = new NDKEvent(getNDK());
  event.kind = 30023;
  event.content = fields.content;
  event.tags = articleTags(fields, Date.now());
  await signAs(event, signer, pubkey);
  const relays = await publishToNetwork(event);
  return { relayCount: relays.size, event };
}

export async function fetchArticle(naddr: string): Promise<NDKEvent | null> {
  const instance = getNDK();
  try {
    const decoded = nip19.decode(naddr);
    if (decoded.type !== "naddr") return null;
    const { identifier, pubkey, kind } = decoded.data;
    const filter: NDKFilter = {
      kinds: [kind as NDKKind],
      authors: [pubkey],
      "#d": [identifier],
      limit: 1,
    };
    const events = await fetchWithTimeout(instance, filter, SINGLE_TIMEOUT);
    return Array.from(events)[0] ?? null;
  } catch {
    return null;
  }
}

const NO_RELAYS = { read: [] as string[], write: [] as string[] };

/**
 * A writer's articles: each of the user's relays asked on its own, plus the
 * writer's own write relays when Relay reach is on (as `fetchUserNotesNIP65`
 * does for notes; with it off, our relays are all the user allowed, issue #35).
 *
 * On its own, because of NDK's early EOSE (see `fetchFromRelay`): measured
 * 2026-10-17 in the capture harness, two relays answered "nothing" within 80 ms,
 * which cut the wait for the third to about 330 ms, and the one relay that held
 * the writer's articles answered at 368 ms. One fetch over all three returned
 * nothing every time; the same relay asked alone returned five.
 */
export async function fetchAuthorArticles(pubkey: string, limit = 20): Promise<NDKEvent[]> {
  const instance = getNDK();
  const filter: NDKFilter = { kinds: [NDKKind.Article], authors: [pubkey], limit };
  const [own, theirs] = await Promise.all([
    relaysToAsk(instance),
    isOutboxRelaysEnabled() ? withTimeout(fetchUserRelayList(pubkey), SINGLE_TIMEOUT, NO_RELAYS).catch(() => NO_RELAYS) : Promise.resolve(NO_RELAYS),
  ]);
  const relays = new Map<string, NDKRelay>(own.map((r) => [r.url, r]));
  if (theirs.write.length > 0) {
    try {
      for (const r of NDKRelaySet.fromRelayUrls(theirs.write, instance).relays) relays.set(r.url, r);
    } catch { /* their relays are a bonus */ }
  }
  const asked = await Promise.all(Array.from(relays.values()).map(async (relay) => ({ relay, ...(await fetchFromRelay(instance, relay, filter, FEED_TIMEOUT)) })));
  // One answer from the network is an answer; what a list says of "nothing" depends on it.
  recordFetchOutcome(heardFromNetwork(asked.filter((a) => a.answered).map((a) => a.relay.url), instance.pool?.relays?.keys() ?? []));
  const byId = new Map<string, NDKEvent>();
  for (const a of asked) for (const e of a.events) if (!byId.has(e.id)) byId.set(e.id, e);
  return Array.from(byId.values()).sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0));
}

export async function fetchArticleFeed(limit = 40, authors?: string[]): Promise<NDKEvent[]> {
  const instance = getNDK();
  const filter: NDKFilter = { kinds: [NDKKind.Article], limit };
  if (authors && authors.length > 0) filter.authors = authors;
  const events = await fetchWithTimeout(instance, filter, FEED_TIMEOUT);
  return Array.from(events).sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0));
}

export async function searchArticles(query: string, limit = 30): Promise<NDKEvent[]> {
  const instance = getNDK();
  const isHashtag = query.startsWith("#");
  const filter: NDKFilter & { search?: string } = isHashtag
    ? { kinds: [NDKKind.Article], "#t": [query.slice(1).toLowerCase()], limit }
    : { kinds: [NDKKind.Article], search: query, limit };
  const events = await fetchWithTimeout(instance, filter, FEED_TIMEOUT);
  return Array.from(events).sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0));
}

export async function fetchByAddr(addr: string): Promise<NDKEvent | null> {
  const instance = getNDK();
  // addr format: "30023:<pubkey>:<d-tag>"
  const parts = addr.split(":");
  if (parts.length < 3) return null;
  const kind = parseInt(parts[0]);
  const pubkey = parts[1];
  const dTag = parts.slice(2).join(":");
  const filter: NDKFilter = {
    kinds: [kind as NDKKind],
    authors: [pubkey],
    "#d": [dTag],
    limit: 1,
  };
  const events = await fetchWithTimeout(instance, filter, SINGLE_TIMEOUT);
  return Array.from(events)[0] ?? null;
}
