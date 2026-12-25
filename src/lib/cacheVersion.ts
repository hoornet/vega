// What an earlier Vega kept in localStorage, brought up to this one's checks,
// once per computer. The cache in SQLite gets the same at its first open
// (`update_cache` in `src-tauri/src/lib.rs`).
//
// 1 (v0.17.4): the lists kept per account as the relays last returned them
// (follows, mutes, bookmarks, media servers) and the date of each saved
// account's profile are dated zero.
// What this device changed since is kept as it was.
//
// 2: mutes and bookmarks on record as added here and not published yet are
// set apart for review (`old` in `ListChanges`, `lib/lists.ts`).
//
// 3: the shows of a stored podcast list are listed for review. That list has
// no date to set to zero (`stores/podcast.ts`).
//
// Each step writes its number when it is done, so one that could not finish is
// tried again at the next start and the ones before it are not repeated.
//
// `main.tsx` runs this before it loads the rest of the app, the stores among
// it, which read these keys as they are created. This module imports nothing,
// so it brings no store with it.

const VERSION_KEY = "wrystr_cache_version";
export const CACHE_VERSION = 3;

const LIST_PREFIXES = ["wrystr_contact_list_", "wrystr_mute_list_", "wrystr_bookmark_list_", "wrystr_media_servers_"];
const ACCOUNTS_KEY = "wrystr_accounts";
const CHANGES_PREFIXES = ["wrystr_mute_changes_", "wrystr_bookmark_changes_"];
const PODCASTS_PREFIX = "wrystr_podcast_subs:";
const PODCASTS_REVIEW_PREFIX = "wrystr_podcast_unconfirmed:";

function parse(raw: string | null): unknown {
  if (raw === null) return null;
  try { return JSON.parse(raw) as unknown; } catch { return null; }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function keysOf(storage: Storage): string[] {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key !== null) keys.push(key);
  }
  return keys;
}

function dateListsZero(storage: Storage): void {
  for (const key of keysOf(storage)) {
    if (!LIST_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    const list = parse(storage.getItem(key));
    if (isRecord(list) && typeof list.createdAt === "number" && list.createdAt !== 0) {
      storage.setItem(key, JSON.stringify({ ...list, createdAt: 0 }));
    }
  }
  const accounts = parse(storage.getItem(ACCOUNTS_KEY));
  if (Array.isArray(accounts) && accounts.some((a) => isRecord(a) && typeof a.profileAt === "number")) {
    storage.setItem(ACCOUNTS_KEY, JSON.stringify(accounts.map((a: unknown) => (isRecord(a) && typeof a.profileAt === "number" ? { ...a, profileAt: 0 } : a))));
  }
}

function setAdditionsApart(storage: Storage): void {
  for (const key of keysOf(storage)) {
    if (!CHANGES_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    const changes = parse(storage.getItem(key));
    if (!isRecord(changes)) continue;
    // No longer than what is there, so it fits a full storage: an empty part is left out.
    const parts = Object.entries(changes).map(([tag, change]) => {
      if (!isRecord(change) || !Array.isArray(change.add) || change.add.length === 0) return [tag, change];
      const removed = Array.isArray(change.remove) && change.remove.length > 0 ? { remove: change.remove as unknown[] } : {};
      // Joined to those set apart already, by a start that ended before this step had its number.
      const old = Array.isArray(change.old) ? (change.old as unknown[]) : [];
      return [tag, { old: [...old, ...(change.add as unknown[])], ...removed }];
    });
    storage.setItem(key, JSON.stringify(Object.fromEntries(parts)));
  }
}

function listPodcastsForReview(storage: Storage): void {
  for (const key of keysOf(storage)) {
    if (!key.startsWith(PODCASTS_PREFIX)) continue;
    const review = PODCASTS_REVIEW_PREFIX + key.slice(PODCASTS_PREFIX.length);
    if (storage.getItem(review) !== null) continue; // under way since a start that could not finish this step
    const shows = parse(storage.getItem(key));
    if (!Array.isArray(shows) || shows.length === 0) continue;
    storage.setItem(review, JSON.stringify(shows.flatMap((show: unknown) => (isRecord(show) && typeof show.feedUrl === "string" ? [show.feedUrl] : []))));
  }
}

/** Brings what is stored up to `CACHE_VERSION`, once. Storage that cannot be read or written is tried again at the next start. */
export function updateStoredCaches(storage: Storage): void {
  try {
    const version = Number(storage.getItem(VERSION_KEY)) || 0;
    if (version >= CACHE_VERSION) return;
    // With no room for the number itself, the steps are still taken, and taken again at the next start.
    const done = (step: number) => { try { storage.setItem(VERSION_KEY, String(step)); } catch { /* full */ } };
    if (version < 1) { dateListsZero(storage); done(1); }
    if (version < 2) { setAdditionsApart(storage); done(2); }
    if (version < 3) { listPodcastsForReview(storage); done(3); }
  } catch {
    // Storage unavailable or full: nothing here is needed to start.
  }
}

if (typeof localStorage !== "undefined") updateStoredCaches(localStorage);
