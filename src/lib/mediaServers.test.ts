import { describe, it, expect } from "vitest";
import {
  hasServerChanges, noServerChanges, parseServerChanges, readServerAddress, recordServerChange, serverFromTag, serversInTags, withServerChanges,
} from "./mediaServers";

const A = "https://a.example";
const B = "https://b.example";
const C = "https://c.example";

describe("readServerAddress", () => {
  it("takes an address with or without https://, in any case, with a trailing slash, as its origin", () => {
    for (const typed of ["https://media.example.com", " media.example.com ", "HTTPS://Media.Example.com/", "https://media.example.com:443"]) {
      expect(readServerAddress(typed)).toEqual({ url: "https://media.example.com" });
    }
    expect(readServerAddress("media.example.com:8443")).toEqual({ url: "https://media.example.com:8443" });
  });

  it("says what is wrong with one it cannot take", () => {
    const problem = (typed: string) => (readServerAddress(typed) as { problem: string }).problem;
    expect(problem("")).toMatch(/Enter/);
    expect(problem("http://media.example.com")).toMatch(/https only/);
    expect(problem("https://me:secret@media.example.com")).toMatch(/public/);
    expect(problem("https://media.example.com/upload")).toMatch(/Try https:\/\/media\.example\.com\./);
    for (const typed of ["media", "two words.com", "ftp://media.example.com", "javascript://x.y", "https://", `https://${"a".repeat(400)}.com`]) {
      expect(problem(typed)).toMatch(/does not look like/);
    }
  });
});

describe("serversInTags", () => {
  it("keeps the order, each server once whatever its spelling, and skips what names no server", () => {
    const tags = [["server", "https://B.example/"], ["alt", "x"], ["server", A], ["server", B], ["server"], ["server", " "], ["r", C]];
    expect(serversInTags(tags).map((s) => s.url)).toEqual([B, A]);
  });

  it("shows an http:// server another app listed, and says Vega cannot use it", () => {
    expect(serverFromTag("http://nas.example:3000/")).toEqual({ url: "http://nas.example:3000", host: "nas.example:3000", skipped: "Vega uploads over https only" });
    expect(serverFromTag(A)?.skipped).toBeNull();
  });

  // Read as no server, they would leave the account with none, and its files would go to services it did not choose.
  it("counts an address Vega cannot read as a server, can take it off the list, and shows no password", () => {
    const long = `https://${"a".repeat(400)}.example`;
    const odd = ["nonsense", "cdn.example", "ftp://files.example", "https://me:secret@c.example/", long];
    const tags = odd.map((url) => ["server", url]);
    const read = serversInTags(tags);
    expect(read.map((s) => s.skipped)).toEqual(odd.map(() => "Vega cannot use this address"));
    expect(read.map((s) => s.host).join()).not.toContain("secret");
    expect(read.every((s) => s.host.length <= 60)).toBe(true);
    for (const server of read) {
      const changes = parseServerChanges(JSON.stringify(recordServerChange(noServerChanges(), { remove: server.url })));
      expect(withServerChanges(tags, changes)).toHaveLength(odd.length - 1);
    }
  });
});

describe("withServerChanges", () => {
  const base = [["alt", "mine"], ["server", "https://A.example/"], ["server", B], ["client", "other"]];

  it("adds after the others and leaves every other tag alone", () => {
    expect(withServerChanges(base, recordServerChange(noServerChanges(), { add: C }))).toEqual([...base, ["server", C]]);
  });

  it("does not add one that is there in another spelling", () => {
    expect(withServerChanges(base, recordServerChange(noServerChanges(), { add: A }))).toEqual(base);
  });

  it("removes a server in every spelling it has", () => {
    const tags = [...base, ["server", A]];
    expect(withServerChanges(tags, recordServerChange(noServerChanges(), { remove: A }))).toEqual([["alt", "mine"], ["server", B], ["client", "other"]]);
  });

  it("puts one first, a new one included, and keeps the rest in order", () => {
    expect(withServerChanges(base, recordServerChange(noServerChanges(), { first: B })).filter((t) => t[0] === "server")).toEqual([["server", B], ["server", "https://A.example/"]]);
    const changes = recordServerChange(recordServerChange(noServerChanges(), { add: C }), { first: C });
    expect(serversInTags(withServerChanges(base, changes)).map((s) => s.url)).toEqual([C, A, B]);
  });

  it("does nothing for a first that is not on the list any more", () => {
    expect(withServerChanges(base, { add: [], remove: [], front: [C] })).toEqual(base);
  });

  // What is shown after the second press is what the first one left, with one more moved; the changes must say the same to the list they are applied to.
  it("puts a second one first before the first is published, and keeps what the first did", () => {
    const tags = [["alt", "mine"], ["server", A], ["server", B], ["server", C]];
    const changes = recordServerChange(recordServerChange(noServerChanges(), { first: B }), { first: C });
    expect(withServerChanges(tags, changes)).toEqual([["alt", "mine"], ["server", C], ["server", B], ["server", A]]);
    expect(withServerChanges(tags, recordServerChange(changes, { first: B }))).toEqual([["alt", "mine"], ["server", B], ["server", C], ["server", A]]);
  });

  it("puts a removed one back where it was", () => {
    const tags = [["server", "http://nas.example"], ["server", A], ["server", B]];
    const removed = recordServerChange(noServerChanges(), { remove: A });
    const back = recordServerChange(removed, { restore: A, order: ["http://nas.example", A, B] });
    expect(withServerChanges(tags, back)).toEqual(tags);
    // The removal may have gone out meanwhile.
    expect(withServerChanges([tags[0], tags[2]], back)).toEqual(tags);
  });

  it("does not change what it was given", () => {
    const copy = JSON.parse(JSON.stringify(base));
    withServerChanges(base, { add: [C], remove: [A], front: [C, B] });
    expect(base).toEqual(copy);
  });
});

describe("recordServerChange", () => {
  it("keeps only the last word on a server", () => {
    let c = recordServerChange(noServerChanges(), { add: A });
    c = recordServerChange(c, { first: A });
    c = recordServerChange(c, { remove: A });
    expect(c).toEqual({ add: [], remove: [A], front: [] });
    c = recordServerChange(c, { add: A });
    expect(c).toEqual({ add: [A], remove: [], front: [] });
  });

  it("knows a change of order is a change", () => {
    expect(hasServerChanges(noServerChanges())).toBe(false);
    expect(hasServerChanges(recordServerChange(noServerChanges(), { first: A }))).toBe(true);
  });
});

describe("parseServerChanges", () => {
  it("reads back what was stored, and takes anything odd as nothing", () => {
    const stored = { add: [A], remove: [B], front: [A, B] };
    expect(parseServerChanges(JSON.stringify(stored))).toEqual(stored);
    for (const raw of [null, "", "{", "[]", "3", "null", JSON.stringify({ add: "x", remove: [1, "", "https://a.example/path"], front: {} })]) {
      expect(parseServerChanges(raw)).toEqual(noServerChanges());
    }
  });
});

// An address with a port is fine to type, and the HTTP plugin has to be allowed to go there. Its scope is a URL
// pattern, and one that names no port ("https://**") means port 443 only. No test that replaces the plugin sees it.
it("can be on any port, for the plugin that uploads too", async () => {
  const fsModule = "node:fs";
  const { readFileSync } = (await import(/* @vite-ignore */ fsModule)) as { readFileSync(path: string, encoding: string): string };
  const { permissions } = JSON.parse(readFileSync("src-tauri/capabilities/default.json", "utf8")) as { permissions: (string | { identifier: string; allow?: { url?: string }[] })[] };
  const http = permissions.flatMap((p) => (typeof p !== "string" && p.identifier.startsWith("http:") ? p.allow ?? [] : []));
  expect(http.map((a) => a.url)).toContain("https://*:*");
});
