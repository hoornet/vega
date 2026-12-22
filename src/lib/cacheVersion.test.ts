import { describe, it, expect, beforeEach } from "vitest";
import { CACHE_VERSION, updateStoredCaches } from "./cacheVersion";
import { parseStoredContactList, newerContactList } from "./contacts";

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
    localStorage.setItem(`wrystr_mute_changes_${ME}`, changes);
    localStorage.setItem(`wrystr_media_server_changes_${ME}`, changes);
    localStorage.setItem("wrystr_relays", JSON.stringify(["wss://r.example"]));
    localStorage.setItem(`wrystr_contact_list_${OTHER}`, "{not json");
    updateStoredCaches(localStorage);
    expect(localStorage.getItem(`wrystr_mute_changes_${ME}`)).toBe(changes);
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
