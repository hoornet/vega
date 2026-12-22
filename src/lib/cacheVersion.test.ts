import { describe, it, expect, beforeEach, vi } from "vitest";
import { CACHE_VERSION, updateStoredCaches } from "./cacheVersion";
import { parseStoredContactList, newerContactList } from "./contacts";
import { parseStoredChanges } from "./lists";

const ME = "a".repeat(64);
const OTHER = "b".repeat(64);
const list = (createdAt: number, p = "f".repeat(64)) => JSON.stringify({ tags: [["p", p]], content: "", createdAt });

beforeEach(() => localStorage.clear());

describe("updateStoredCaches", () => {
  it("dates every account's stored lists zero and keeps what they hold", () => {
    for (const key of [`wrystr_contact_list_${ME}`, `wrystr_mute_list_${OTHER}`, `wrystr_bookmark_list_${ME}`, `wrystr_media_servers_${ME}`]) {
      localStorage.setItem(key, list(1_710_000_000));
    }
    updateStoredCaches(localStorage);
    for (const key of [`wrystr_contact_list_${ME}`, `wrystr_mute_list_${OTHER}`, `wrystr_bookmark_list_${ME}`, `wrystr_media_servers_${ME}`]) {
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ tags: [["p", "f".repeat(64)]], content: "", createdAt: 0 });
    }
  });

  it("still reads as a stored list, which the list a relay returns replaces", () => {
    localStorage.setItem(`wrystr_contact_list_${ME}`, list(1_710_000_000, "c".repeat(64)));
    updateStoredCaches(localStorage);
    const held = parseStoredContactList(localStorage.getItem(`wrystr_contact_list_${ME}`));
    const fromRelay = { tags: [["p", "d".repeat(64)]], content: "", createdAt: 1_700_000_000 };
    expect(newerContactList(held, fromRelay)).toBe(fromRelay);
    expect(newerContactList(held, null)).toBe(held);
  });

  it("leaves what this device changed, and every other key, as it was", () => {
    const changes = JSON.stringify({ add: ["x"], remove: [] });
    const removed = JSON.stringify({ p: { add: [], remove: ["y"] } });
    localStorage.setItem(`wrystr_mute_changes_${ME}`, removed);
    localStorage.setItem(`wrystr_bookmark_changes_${ME}`, "{not json");
    localStorage.setItem(`wrystr_media_server_changes_${ME}`, changes);
    localStorage.setItem("wrystr_relays", JSON.stringify(["wss://r.example"]));
    localStorage.setItem(`wrystr_contact_list_${OTHER}`, "{not json");
    updateStoredCaches(localStorage);
    expect(localStorage.getItem(`wrystr_mute_changes_${ME}`)).toBe(removed);
    expect(localStorage.getItem(`wrystr_bookmark_changes_${ME}`)).toBe("{not json");
    expect(localStorage.getItem(`wrystr_media_server_changes_${ME}`)).toBe(changes);
    expect(localStorage.getItem("wrystr_relays")).toBe(JSON.stringify(["wss://r.example"]));
    expect(localStorage.getItem(`wrystr_contact_list_${OTHER}`)).toBe("{not json");
  });

  it("dates zero the profile each saved account's name came from", () => {
    localStorage.setItem("wrystr_accounts", JSON.stringify([
      { pubkey: ME, loginType: "nsec", name: "Me", profileAt: 1_710_000_000 },
      { pubkey: OTHER, loginType: "pubkey" },
    ]));
    updateStoredCaches(localStorage);
    expect(JSON.parse(localStorage.getItem("wrystr_accounts")!)).toEqual([
      { pubkey: ME, loginType: "nsec", name: "Me", profileAt: 0 },
      { pubkey: OTHER, loginType: "pubkey" },
    ]);
  });

  const feed = (name: string) => ({ feedUrl: `https://${name}.example/feed`, title: name });
  const MARK = `wrystr_podcast_unconfirmed:${ME}`;
  const marks = () => Object.keys(localStorage).filter((key) => key.startsWith("wrystr_podcast_unconfirmed:"));

  it("lists the shows of each stored podcast list for review, from any version before, and none for an empty one", () => {
    for (const before of [null, "1", "2"]) {
      localStorage.clear();
      if (before) localStorage.setItem("wrystr_cache_version", before);
      localStorage.setItem(`wrystr_podcast_subs:${ME}`, JSON.stringify([feed("a"), feed("b"), { title: "no address" }]));
      localStorage.setItem(`wrystr_podcast_subs:${OTHER}`, "[]");
      localStorage.setItem("wrystr_podcast_subs", JSON.stringify([feed("a")]));
      updateStoredCaches(localStorage);
      expect(JSON.parse(localStorage.getItem(MARK)!)).toEqual(["https://a.example/feed", "https://b.example/feed"]);
      expect(marks()).toEqual([MARK]);
      expect(localStorage.getItem("wrystr_cache_version")).toBe("3");
    }
  });

  it("finishes the podcast lists at a later start when there was no room, without repeating the rest", () => {
    localStorage.setItem(`wrystr_contact_list_${ME}`, list(1_710_000_000));
    localStorage.setItem(`wrystr_mute_changes_${ME}`, JSON.stringify({ p: { add: ["x"], remove: [] } }));
    localStorage.setItem(`wrystr_podcast_subs:${ME}`, JSON.stringify([feed("a")]));
    const setItem = Storage.prototype.setItem;
    // As a full storage does: what is there can be written again no longer than it was, and the short version key fits.
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (key !== "wrystr_cache_version" && value.length > (this.getItem(key)?.length ?? 0)) throw new DOMException("full", "QuotaExceededError");
      return setItem.call(this, key, value);
    });
    try { updateStoredCaches(localStorage); } finally { full.mockRestore(); }
    expect(localStorage.getItem("wrystr_cache_version")).toBe("2");
    expect(JSON.parse(localStorage.getItem(`wrystr_mute_changes_${ME}`)!)).toEqual({ p: { old: ["x"] } });
    expect(marks()).toEqual([]);

    const muted = JSON.stringify({ p: { add: ["y"], remove: [], old: ["x"] } }); // "y" by hand since
    localStorage.setItem(`wrystr_mute_changes_${ME}`, muted);
    localStorage.setItem(`wrystr_contact_list_${ME}`, list(1_720_000_000)); // returned by a relay since
    updateStoredCaches(localStorage);
    expect(JSON.parse(localStorage.getItem(`wrystr_contact_list_${ME}`)!).createdAt).toBe(1_720_000_000);
    expect(localStorage.getItem(`wrystr_mute_changes_${ME}`)).toBe(muted);
    expect(marks()).toEqual([MARK]);
    expect(localStorage.getItem("wrystr_cache_version")).toBe("3");
  });

  it("sets apart what is on record as muted or bookmarked and not published yet, for every account", () => {
    localStorage.setItem("wrystr_cache_version", "1");
    localStorage.setItem(`wrystr_mute_changes_${ME}`, JSON.stringify({ p: { add: ["x", "y"], remove: ["z"] } }));
    localStorage.setItem(`wrystr_bookmark_changes_${OTHER}`, JSON.stringify({ e: { add: ["n"], remove: [] }, a: { add: [], remove: ["m"] } }));
    updateStoredCaches(localStorage);
    expect(parseStoredChanges(localStorage.getItem(`wrystr_mute_changes_${ME}`))).toEqual({ p: { add: [], remove: ["z"], old: ["x", "y"] } });
    expect(parseStoredChanges(localStorage.getItem(`wrystr_bookmark_changes_${OTHER}`))).toEqual({ e: { add: [], remove: [], old: ["n"] }, a: { add: [], remove: ["m"] } });
  });

  it("does not date the lists again when only the records could not be written", () => {
    const CHANGES = `wrystr_mute_changes_${ME}`;
    localStorage.setItem(`wrystr_contact_list_${ME}`, list(1_710_000_000));
    localStorage.setItem(CHANGES, JSON.stringify({ p: { add: ["x"], remove: [] } }));
    const setItem = Storage.prototype.setItem;
    const refused = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === CHANGES) throw new DOMException("full", "QuotaExceededError");
      return setItem.call(this, key, value);
    });
    try { updateStoredCaches(localStorage); } finally { refused.mockRestore(); }
    expect(localStorage.getItem("wrystr_cache_version")).toBe("1");
    localStorage.setItem(`wrystr_contact_list_${ME}`, list(1_720_000_000)); // returned by a relay since
    updateStoredCaches(localStorage);
    expect(JSON.parse(localStorage.getItem(`wrystr_contact_list_${ME}`)!).createdAt).toBe(1_720_000_000);
    expect(JSON.parse(localStorage.getItem(CHANGES)!)).toEqual({ p: { old: ["x"] } });
  });

  it("takes every step although there is no room for the number, and again at the next start", () => {
    localStorage.setItem(`wrystr_contact_list_${ME}`, list(1_710_000_000));
    localStorage.setItem(`wrystr_mute_changes_${ME}`, JSON.stringify({ p: { add: ["x"], remove: [] } }));
    localStorage.setItem(`wrystr_podcast_subs:${ME}`, JSON.stringify([feed("a")]));
    const setItem = Storage.prototype.setItem;
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (this.getItem(key) === null) throw new DOMException("full", "QuotaExceededError");
      return setItem.call(this, key, value);
    });
    try { updateStoredCaches(localStorage); } finally { full.mockRestore(); }
    expect(localStorage.getItem("wrystr_cache_version")).toBeNull();
    expect(JSON.parse(localStorage.getItem(`wrystr_contact_list_${ME}`)!).createdAt).toBe(0);
    expect(JSON.parse(localStorage.getItem(`wrystr_mute_changes_${ME}`)!)).toEqual({ p: { old: ["x"] } });
    updateStoredCaches(localStorage);
    expect(marks()).toEqual([MARK]);
    expect(JSON.parse(localStorage.getItem(`wrystr_mute_changes_${ME}`)!)).toEqual({ p: { old: ["x"] } });
    expect(localStorage.getItem("wrystr_cache_version")).toBe("3");
  });

  it("loses none of them when it runs again after a start that ended halfway", () => {
    localStorage.setItem("wrystr_cache_version", "1");
    localStorage.setItem(`wrystr_mute_changes_${ME}`, JSON.stringify({ p: { add: ["y"], remove: [], old: ["x"] } }));
    updateStoredCaches(localStorage);
    expect(JSON.parse(localStorage.getItem(`wrystr_mute_changes_${ME}`)!)).toEqual({ p: { old: ["x", "y"] } });
  });

  it("keeps a review already under way", () => {
    localStorage.setItem("wrystr_cache_version", "1");
    localStorage.setItem(`wrystr_podcast_subs:${ME}`, JSON.stringify([feed("a"), feed("b")]));
    localStorage.setItem(MARK, "[]");
    updateStoredCaches(localStorage);
    expect(localStorage.getItem(MARK)).toBe("[]");
  });

  it("does not date a list zero again that was read under version 1", () => {
    localStorage.setItem("wrystr_cache_version", "1");
    localStorage.setItem(`wrystr_contact_list_${ME}`, list(1_710_000_000));
    updateStoredCaches(localStorage);
    expect(parseStoredContactList(localStorage.getItem(`wrystr_contact_list_${ME}`))?.createdAt).toBe(1_710_000_000);
  });

  it("does it once", () => {
    updateStoredCaches(localStorage);
    expect(localStorage.getItem("wrystr_cache_version")).toBe(String(CACHE_VERSION));
    localStorage.setItem(`wrystr_contact_list_${ME}`, list(1_700_000_000));
    updateStoredCaches(localStorage);
    expect(parseStoredContactList(localStorage.getItem(`wrystr_contact_list_${ME}`))?.createdAt).toBe(1_700_000_000);
  });

  it("runs before anything that reads storage is created", async () => {
    // The stores read these keys as they are created. The order of static
    // imports is not enough: the build hoists the chunks main.tsx imports
    // ahead of its own code, and the account store read storage first. So
    // main.tsx imports only what has no imports of its own, and loads the
    // rest with a dynamic import, which runs only when it is reached.
    const fsModule = "node:fs";
    const { readFileSync } = (await import(/* @vite-ignore */ fsModule)) as { readFileSync(path: string, encoding: string): string };
    const main = readFileSync("src/main.tsx", "utf8");
    const imports = [...main.matchAll(/^import [^;]*?["']([^"']+)["']/gm)].map((m) => m[1]);
    expect(imports).toEqual(["./lib/tauri-dev-mock", "./lib/cacheVersion"]);
    expect(main).toMatch(/^void import\("\.\/bootstrap"\);$/m);
    for (const leaf of ["src/lib/tauri-dev-mock.ts", "src/lib/cacheVersion.ts"]) {
      expect(readFileSync(leaf, "utf8"), leaf).not.toMatch(/^import /m);
    }
  });
});
