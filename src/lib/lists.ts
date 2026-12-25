// Pure rules for a NIP-51 list the user owns: the mute list (kind 10000) and
// the bookmark list (kind 10003). They are replaceable events, like the
// contact list, and were open to the same accident (see `contacts.ts`): a
// list built from what this device held, published whole over a longer one
// elsewhere, with `content` (where other clients keep the private items)
// written empty every time. The rules:
//
//   1. A change is recorded as *which* entry was added or removed here, and
//      applied to the newest list the relays hold at the time it goes out.
//      Everything else in that list, tags of other kinds and the content,
//      survives.
//   2. Nothing is published while the relays' list is not known. "They have
//      none" and "they did not all answer" are different results.
//
// Nothing here touches the network; `storedKeys` reads localStorage.

import type { ContactListResult, ContactListSnapshot } from "./contacts";

/** The parts of a list event that matter for editing it; the shape the contact list uses. */
export type ListSnapshot = ContactListSnapshot;

/**
 * A saved list to be reviewed by its owner: one with something in it, dated
 * zero (`cacheVersion.ts`). An empty one dated zero starts a new list.
 */
export function isUnconfirmed(list: ListSnapshot | null): list is ListSnapshot {
  return list !== null && list.createdAt === 0 && (list.tags.length > 0 || list.content !== "");
}

/** That list once its owner chose to use it. Dated one, so whatever a relay returns is still newer. */
export const confirmedByOwner = (list: ListSnapshot): ListSnapshot => ({ ...list, createdAt: 1 });

/** The start of a first list, once the relays have said that there is none. Good for this session (`parseStoredBase`). */
export const emptyList = (): ListSnapshot => ({ tags: [], content: "", createdAt: 0 });

/** The same by its owner's choice, or for a key made here: good until a relay returns a list. */
export const startedEmpty = (): ListSnapshot => confirmedByOwner(emptyList());

/**
 * What `base` is good for after a read. "usable": build on it. "ask": the
 * relays that answered have no list, so its owner is asked to review it.
 * "unread": no relay answered; wait for a read that succeeds.
 */
export function standingOf(read: ContactListResult, base: ListSnapshot | null): "usable" | "ask" | "unread" {
  if (read.status === "found" || !isUnconfirmed(base)) return "usable";
  return read.status === "none" || read.partly ? "ask" : "unread";
}

/** Every relay of the user's own was connected, was asked and answered that it has no list. */
export const surelyNone = (read: { status: string; down?: string[] }): boolean => read.status === "none" && !read.down;

/** The entries of one tag kind, in list order, without duplicates. */
export function tagValues(tags: string[][], name: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of tags) {
    if (t[0] !== name || !t[1] || seen.has(t[1])) continue;
    seen.add(t[1]);
    out.push(t[1]);
  }
  return out;
}

/**
 * This device's say on a list, per tag kind: entries it added, entries it removed, not yet on the relays.
 * `old`: entries an earlier version kept as added, for the owner to review
 * (`cacheVersion.ts`). They are shown, and count as no change until then. As
 * short a name as `add`, so that moving them there fits a full storage.
 */
export type ListChanges = Record<string, { add: string[]; remove: string[]; old?: string[] }>;

export function noChanges(): ListChanges {
  return {};
}

export function hasChanges(changes: ListChanges): boolean {
  return Object.values(changes).some((c) => c.add.length > 0 || c.remove.length > 0);
}

/** `changes` with one entry added or removed here; the opposite record for the same entry is dropped. */
export function recordChange(changes: ListChanges, tag: string, change: { add: string } | { remove: string }): ListChanges {
  const prev = changes[tag] ?? { add: [], remove: [] };
  const next = "add" in change
    ? { add: prev.add.includes(change.add) ? prev.add : [...prev.add, change.add], remove: prev.remove.filter((v) => v !== change.add) }
    : { add: prev.add.filter((v) => v !== change.remove), remove: prev.remove.includes(change.remove) ? prev.remove : [...prev.remove, change.remove] };
  // Added or removed by hand, it needs no review.
  const value = "add" in change ? change.add : change.remove;
  const old = (prev.old ?? []).filter((v) => v !== value);
  return { ...changes, [tag]: old.length > 0 ? { ...next, old } : next };
}

/** The entries of `changes` still to be reviewed, as tags, without those that are in `base`. */
export function oldEntries(changes: ListChanges, base: string[][]): string[][] {
  return Object.entries(changes).flatMap(([name, { old = [] }]) => {
    const have = new Set(tagValues(base, name));
    return old.filter((v) => !have.has(v)).map((v) => [name, v]);
  });
}

/** `changes` with only those of them left to review that are in `asked`. */
export function onlyOld(changes: ListChanges, asked: string[][]): ListChanges {
  const keep = new Set(asked.map(([name, value]) => `${name}:${value}`));
  return Object.fromEntries(Object.entries(changes).map(([name, { add, remove, old = [] }]) =>
    [name, { add, remove, old: old.filter((v) => keep.has(`${name}:${v}`)) }]));
}

/** `changes` with those entries counted as added: to show them, and once their owner said so. */
export function withOldAdded(changes: ListChanges): ListChanges {
  return Object.fromEntries(Object.entries(changes).map(([name, { add, remove, old = [] }]) =>
    [name, { add: [...old, ...add.filter((v) => !old.includes(v))], remove }]));
}

/** `changes` without them. */
export function withoutOld(changes: ListChanges): ListChanges {
  return Object.fromEntries(Object.entries(changes).map(([name, { add, remove }]) => [name, { add, remove }]));
}

/**
 * The tags for the next list: `base` with this device's changes applied.
 * Removed entries go, added ones come at the end, and every other tag is
 * carried over untouched and in order.
 */
export function withListChanges(base: string[][], changes: ListChanges): string[][] {
  let tags = base.map((t) => [...t]);
  for (const [name, { add, remove }] of Object.entries(changes)) {
    const gone = new Set(remove);
    tags = tags.filter((t) => !(t[0] === name && gone.has(t[1])));
    const have = new Set(tagValues(tags, name));
    for (const v of add) if (!have.has(v)) { tags.push([name, v]); have.add(v); }
  }
  return tags;
}

/**
 * Whether another account on this computer that can sign already keeps this list here
 * (its relays' copy or its own changes), under keys `<prefix><pubkey>`.
 * Builds before v0.16.2 kept one mute list and one bookmark list for the
 * whole computer. That list belongs to the first account that takes it over;
 * once any account keeps a list of its own, it has been taken. From v0.16.2
 * to v0.16.4 every account added later was given it as well, and published
 * it under its own key, which put one person's mutes and bookmarks on all
 * their accounts for anyone to compare.
 */
export function listHeldByAnotherAccount(
  storedKeys: Iterable<string>, prefixes: string[], pubkey: string, readOnly: (pubkey: string) => boolean = () => false,
): boolean {
  for (const key of storedKeys) {
    for (const prefix of prefixes) {
      if (!key.startsWith(prefix) || key.length <= prefix.length) continue;
      const owner = key.slice(prefix.length);
      // An account that has not taken the old list (read-only, or its handover not saved) keeps the relays' copy of its own.
      if (owner !== pubkey && !readOnly(owner)) return true;
    }
  }
  return false;
}

/**
 * Whether `pubkey` is saved on this computer as a read-only account (signed in
 * with a public key). Such an account cannot publish, so it must not take over
 * the old computer-wide lists: they would be deleted once taken, and the
 * account they belong to would never get them. Read from the saved accounts
 * (`wrystr_accounts`), which the stores here cannot ask the user store for.
 */
export function savedAsReadOnly(pubkey: string): boolean {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem("wrystr_accounts") ?? "[]");
    if (!Array.isArray(parsed)) return false;
    return parsed.some((a) => typeof a === "object" && a !== null
      && (a as { pubkey?: unknown }).pubkey === pubkey && (a as { loginType?: unknown }).loginType === "pubkey");
  } catch {
    return false;
  }
}

/**
 * The accounts that loaded a list while the old computer-wide one was here and
 * did not take it: read-only ones, and any whose handover could not be saved.
 * The relays' copy such an account keeps does not mean it took the old list,
 * not even once the same account signs in with its key: being read-only is
 * not a property of the account for good, and a failed save is retried.
 */
export function notTakenBy(key: string): Set<string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return new Set(Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string") : []);
  } catch {
    return new Set();
  }
}

/** Records that `pubkey` has not taken the old list; false when that could not be saved. */
export function recordNotTaken(key: string, pubkey: string): boolean {
  const accounts = notTakenBy(key);
  if (accounts.has(pubkey)) return true;
  accounts.add(pubkey);
  try { localStorage.setItem(key, JSON.stringify([...accounts])); return true; } catch { return false; }
}

/** Every key in localStorage; none when it cannot be read. */
export function storedKeys(): string[] {
  const out: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k !== null) out.push(k);
    }
  } catch { /* storage blocked: nothing known */ }
  return out;
}

/** A stored record of changes, read strictly: anything odd is no record. */
export function parseStoredChanges(raw: string | null): ListChanges {
  if (!raw) return {};
  try {
    const v: unknown = JSON.parse(raw);
    if (typeof v !== "object" || v === null || Array.isArray(v)) return {};
    const out: ListChanges = {};
    for (const [name, c] of Object.entries(v as Record<string, unknown>)) {
      if (typeof c !== "object" || c === null) continue;
      const { add, remove, old } = c as Record<string, unknown>;
      const strings = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : []);
      out[name] = { add: strings(add), remove: strings(remove) };
      if (strings(old).length > 0) out[name].old = strings(old);
    }
    return out;
  } catch {
    return {};
  }
}
