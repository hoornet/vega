// What an earlier Vega kept in localStorage, brought up to this one's checks,
// once per computer. The cache in SQLite gets the same at its first open
// (`update_cache` in `src-tauri/src/lib.rs`).
//
// 1 (v0.17.4): the lists kept per account as the relays last returned them
// (follows, mutes, bookmarks, media servers) and the date of each saved
// account's profile are dated zero.
// What this device changed since is kept as it was.
//
// `main.tsx` runs this before it loads the rest of the app, the stores among
// it, which read these keys as they are created. This module imports nothing,
// so it brings no store with it.

const VERSION_KEY = "wrystr_cache_version";
export const CACHE_VERSION = 1;

const LIST_PREFIXES = ["wrystr_contact_list_", "wrystr_mute_list_", "wrystr_bookmark_list_", "wrystr_media_servers_"];
const ACCOUNTS_KEY = "wrystr_accounts";

function parse(raw: string | null): unknown {
  if (raw === null) return null;
  try { return JSON.parse(raw) as unknown; } catch { return null; }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Brings what is stored up to `CACHE_VERSION`, once. Storage that cannot be read or written is tried again at the next start. */
export function updateStoredCaches(storage: Storage): void {
  try {
    if (Number(storage.getItem(VERSION_KEY)) >= CACHE_VERSION) return;
    const lists: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key && LIST_PREFIXES.some((prefix) => key.startsWith(prefix))) lists.push(key);
    }
    for (const key of lists) {
      const list = parse(storage.getItem(key));
      if (isRecord(list) && typeof list.createdAt === "number" && list.createdAt !== 0) {
        storage.setItem(key, JSON.stringify({ ...list, createdAt: 0 }));
      }
    }
    const accounts = parse(storage.getItem(ACCOUNTS_KEY));
    if (Array.isArray(accounts) && accounts.some((a) => isRecord(a) && typeof a.profileAt === "number")) {
      storage.setItem(ACCOUNTS_KEY, JSON.stringify(accounts.map((a: unknown) => (isRecord(a) && typeof a.profileAt === "number" ? { ...a, profileAt: 0 } : a))));
    }
    storage.setItem(VERSION_KEY, String(CACHE_VERSION));
  } catch {
    // Storage unavailable or full: nothing here is needed to start.
  }
}

if (typeof localStorage !== "undefined") updateStoredCaches(localStorage);
