// The media servers an account uploads to: the rules for its Blossom server
// list (BUD-03, kind 10063), without the network or the store.
//
// The list is a replaceable event and public. Its `server` tags are in order
// of preference, and other clients write them their own way (a trailing
// slash, capitals), so two tags are the same server when their origin is the
// same: every Blossom endpoint is at the root of its domain (BUD-01). As for
// mutes and bookmarks, a change made here is recorded as a change and applied
// to the newest list the relays hold; see `lists.ts`.

import { clipText } from "./utils";

const MAX_ADDRESS = 300;

export interface MediaServer {
  /** The server's origin, `https://cdn.example.com`: no trailing slash. For an address Vega cannot read, the address as it stands. */
  url: string;
  /** What to call it: the host, with a port if it has one. */
  host: string;
  /** Why Vega sends it no files, or null. Another app may have listed a server Vega cannot use. */
  skipped: string | null;
}

const HTTP_ONLY = "Vega uploads over https only";
const UNREADABLE = "Vega cannot use this address";

export type AddressReading = { url: string } | { problem: string };

/** What someone typed as their server's address, as an origin, or why it cannot be one. */
export function readServerAddress(typed: string): AddressReading {
  const text = typed.trim();
  if (!text) return { problem: "Enter your server's address." };
  const bad = { problem: "That does not look like a server address. It should be like https://media.example.com." };
  if (text.length > MAX_ADDRESS || /\s/.test(text)) return bad;
  let parsed: URL;
  try {
    parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return bad;
  }
  if (parsed.username || parsed.password) {
    return { problem: "Leave the user name and password out of the address: this list is public." };
  }
  if (parsed.protocol === "http:") {
    return { problem: "Vega uploads over https only, so the address has to start with https://." };
  }
  if (parsed.protocol !== "https:" || !/[.:]/.test(parsed.hostname)) return bad;
  if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
    return { problem: `A Blossom server answers at the top of its address. Try ${parsed.origin}.` };
  }
  return { url: parsed.origin };
}

/**
 * The server a `server` tag names, or null for a tag that names none.
 *
 * An address Vega cannot use is a server all the same. Read as no server, an
 * account whose list holds only such a one would count as having none, and
 * its files would go to services it did not choose.
 */
export function serverFromTag(value: string | undefined): MediaServer | null {
  const address = value?.trim();
  if (!address) return null;
  let parsed: URL | null = null;
  try { parsed = new URL(address); } catch { /* no address at all */ }
  const web = parsed && (parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.hostname ? parsed : null;
  if (!web || web.username || web.password || address.length > MAX_ADDRESS) {
    return { url: address, host: clipText(web?.host ?? address, 60), skipped: UNREADABLE };
  }
  return { url: web.origin, host: web.host, skipped: web.protocol === "https:" ? null : HTTP_ONLY };
}

const serverOf = (tag: string[]): string | null => (tag[0] === "server" ? serverFromTag(tag[1])?.url ?? null : null);

/** The servers a list names, in its order, each once. */
export function serversInTags(tags: string[][]): MediaServer[] {
  const out: MediaServer[] = [];
  for (const tag of tags) {
    const server = tag[0] === "server" ? serverFromTag(tag[1]) : null;
    if (server && !out.some((s) => s.url === server.url)) out.push(server);
  }
  return out;
}

/** This device's say on the list, not yet on the relays. Servers are origins. */
export interface ServerChanges {
  add: string[];
  remove: string[];
  /** The servers put first here, the last one first: each press of "Make first" puts one before the others. */
  front: string[];
}

export const noServerChanges = (): ServerChanges => ({ add: [], remove: [], front: [] });

export function hasServerChanges(changes: ServerChanges): boolean {
  return changes.add.length > 0 || changes.remove.length > 0 || changes.front.length > 0;
}

/** `restore` takes a removal back: the server returns to its place in `order`, the list as it was. */
export type ServerChange = { add: string } | { remove: string } | { first: string } | { restore: string; order: string[] };

export function recordServerChange(changes: ServerChanges, change: ServerChange): ServerChanges {
  const without = (list: string[], url: string) => list.filter((v) => v !== url);
  if ("add" in change) {
    return { ...changes, add: [...without(changes.add, change.add), change.add], remove: without(changes.remove, change.add) };
  }
  if ("restore" in change) return { ...recordServerChange(changes, { add: change.restore }), front: [...change.order] };
  if ("remove" in change) {
    return {
      add: without(changes.add, change.remove),
      remove: [...without(changes.remove, change.remove), change.remove],
      front: without(changes.front, change.remove),
    };
  }
  return { ...changes, front: [change.first, ...without(changes.front, change.first)] };
}

/**
 * The tags for the next list: `base` with this device's changes applied.
 * A removed server goes in every spelling it has there, an added one comes
 * after the others, and the ones put first come before them. Every other tag
 * is carried over untouched.
 */
export function withServerChanges(base: string[][], changes: ServerChanges): string[][] {
  const gone = new Set(changes.remove);
  const tags = base.map((t) => [...t]).filter((t) => { const url = serverOf(t); return !(url && gone.has(url)); });
  for (const url of changes.add) if (!tags.some((t) => serverOf(t) === url)) tags.push(["server", url]);
  const start = tags.findIndex((t) => serverOf(t) !== null);
  const front = changes.front.flatMap((url) => {
    const at = tags.findIndex((t) => serverOf(t) === url);
    return at < 0 ? [] : tags.splice(at, 1);
  });
  if (front.length > 0) tags.splice(start, 0, ...front);
  return tags;
}

/** A stored record of changes, read strictly: anything odd is no record. */
export function parseServerChanges(raw: string | null): ServerChanges {
  if (!raw) return noServerChanges();
  try {
    const v: unknown = JSON.parse(raw);
    if (typeof v !== "object" || v === null) return noServerChanges();
    const { add, remove, front } = v as Record<string, unknown>;
    const origins = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === "string" && serverFromTag(s)?.url === s) : []);
    return { add: origins(add), remove: origins(remove), front: origins(front) };
  } catch {
    return noServerChanges();
  }
}
