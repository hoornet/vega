import { describe, it, expect, vi, beforeEach } from "vitest";

const net = vi.hoisted(() => ({ up: [] as { url: string }[], pool: { relays: new Map<string, { url: string }>(), temporaryRelayTimers: new Map<string, unknown>() }, answers: {} as Record<string, { events: unknown[]; answered: boolean }> }));
vi.mock("./core", async (original) => ({
  ...(await original<typeof import("./core")>()),
  getNDK: () => ({ pool: net.pool }),
  relaysToAsk: async () => net.up,
  fetchFromRelay: async (_ndk: unknown, relay: { url: string }) => net.answers[relay.url] ?? { events: [], answered: true },
}));

import { fetchReplaceableList } from "./lists";
import { getNDK, getStoredRelayUrls, relaysDown } from "./core";

const A = "wss://a.example";
const B = "wss://b.example";
const LOCAL = "ws://127.0.0.1:4869";
const TUNNEL = "ws://127.0.0.1:7777";
const mine = (...urls: string[]) => localStorage.setItem("wrystr_relays", JSON.stringify(urls));
const up = (...urls: string[]) => { net.up = urls.map((url) => ({ url })); };
/** In NDK's pool, connected or not. */
const pooled = (...urls: string[]) => { net.pool.relays = new Map(urls.map((url) => [url, { url }])); };
const down = (asked: { url: string }[]) => relaysDown(getNDK(), asked);

beforeEach(() => {
  localStorage.clear();
  // The one-time changes to an old list have been made.
  localStorage.setItem("wrystr_vega_relay_added", "1");
  localStorage.setItem("wrystr_vega_relay2_dropped", "1");
  net.answers = {};
  net.pool.temporaryRelayTimers = new Map();
  pooled();
});

describe("relaysDown", () => {
  it("is about the relays on this computer's list, however their address is written", () => {
    mine(A, `${B}/`);
    expect(down([{ url: `${A}/` }, { url: B }])).toEqual([]);
    expect(down([{ url: `${A}/` }])).toEqual([B]);
    expect(down([{ url: A }, { url: B }, { url: "wss://other.example" }])).toEqual([]);
  });

  it("knows the default relays, and one written with capitals", () => {
    const defaults = getStoredRelayUrls();
    expect(down(defaults.map((url) => ({ url })))).toEqual([]);
    expect(down(defaults.slice(1).map((url) => ({ url })))).toHaveLength(1);
    mine("wss://A.Example");
    expect(down([{ url: `${A}/` }])).toEqual([]);
  });

  it("counts a relay at a local address that is on the list, and not the built-in one", () => {
    mine(A, TUNNEL);
    pooled(A, TUNNEL, LOCAL);
    expect(down([{ url: A }])).toEqual([TUNNEL]);
    expect(down([{ url: A }, { url: TUNNEL }])).toEqual([]);
  });

  it("counts the relays of the account's published list, and none that is only read from for a while", () => {
    mine(A);
    pooled(`${A}/`, `${B}/`);
    expect(down([{ url: `${A}/` }])).toEqual([B]);
    expect(down([{ url: `${A}/` }, { url: `${B}/` }])).toEqual([]);
    net.pool.temporaryRelayTimers = new Map([[`${B}/`, 1]]);
    expect(down([{ url: `${A}/` }])).toEqual([]);
    mine(A, B); // on both lists: named once
    net.pool.temporaryRelayTimers = new Map();
    expect(down([{ url: `${A}/` }])).toEqual([B]);
  });
});

describe("a read that finds no list", () => {
  it("says when a relay was down, and so not asked", async () => {
    mine(A, B);
    up(A, B);
    expect(await fetchReplaceableList(10000, "me")).toEqual({ status: "none" });
    up(A);
    expect(await fetchReplaceableList(10000, "me")).toEqual({ status: "none", down: [B] });
  });

  it("is still not known when a relay that was asked stays silent", async () => {
    mine(A, B);
    up(A);
    net.answers = { [A]: { events: [], answered: false } };
    expect(await fetchReplaceableList(10000, "me")).toEqual({ status: "unknown" });
  });

  it("believes a relay at a local address on the list, and waits for its answer", async () => {
    mine(TUNNEL);
    up(TUNNEL);
    pooled(TUNNEL);
    expect(await fetchReplaceableList(10000, "me")).toEqual({ status: "none" });
    mine(A, TUNNEL);
    up(A, TUNNEL);
    pooled(A, TUNNEL);
    net.answers = { [TUNNEL]: { events: [], answered: false } };
    expect(await fetchReplaceableList(10000, "me")).toEqual({ status: "unknown", partly: true });
  });

  it("does not take the built-in relay's word for it", async () => {
    mine(A);
    up(LOCAL);
    pooled(A, LOCAL);
    expect(await fetchReplaceableList(10000, "me")).toEqual({ status: "unknown" });
  });
});
