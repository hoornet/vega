import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The search relays have connections of their own, so a search does not go
// through `fetchWithTimeout`. With the network gone it used to leave the
// answered and unanswered totals untouched, and the view said "No results".

/** What each search relay does when asked: resolve with events (at once, or after so many milliseconds), never answer, or throw. And which ones are down. */
const relays = vi.hoisted(() => ({ behaviour: new Map<string, "empty" | "silent" | "throws" | "found" | number>(), down: new Set<string>() }));

vi.mock("@nostr-dev-kit/ndk", async (original) => {
  const real = await original<typeof import("@nostr-dev-kit/ndk")>();
  class FakeSearchNDK {
    private url: string;
    // What the app's incoming-event check reads off an instance (see authentic.ts).
    subManager = { dispatchEvent() { /* no relay events here */ } };
    asyncSigVerification = false;
    constructor(opts: { explicitRelayUrls: string[] }) { this.url = opts.explicitRelayUrls[0]; }
    get pool() { return { relays: new Map([[this.url, { url: `${this.url}/`, connected: !relays.down.has(this.url) }]]) }; }
    async connect() { if (relays.down.has(this.url)) await new Promise(() => { /* never */ }); }
    fetchEvents() {
      const how = relays.behaviour.get(this.url) ?? "silent";
      if (how === "throws") return Promise.reject(new Error("socket closed"));
      if (how === "silent") return new Promise(() => { /* never */ });
      const events = new Set([{ id: `from-${this.url}`, pubkey: this.url, created_at: 1000 }]);
      if (typeof how === "number") return new Promise((resolve) => setTimeout(() => resolve(events), how));
      if (how === "found") return Promise.resolve(events);
      return Promise.resolve(new Set());
    }
  }
  return { ...real, default: FakeSearchNDK };
});

import { fetchMark, unansweredSince } from "./fetchTotals";
import { searchUsers } from "./search";

const URLS = ["wss://relay.nostr.band", "wss://search.nos.today", "wss://nostr.wine"];
const all = (how: "empty" | "silent" | "throws" | "found") => URLS.forEach((url) => relays.behaviour.set(url, how));

/** One people search, run past the relays' time limit. */
const search = async () => {
  const mark = fetchMark();
  const done = searchUsers("vega");
  await vi.advanceTimersByTimeAsync(9000);
  return { found: await done, unanswered: unansweredSince(mark) };
};

beforeEach(() => { vi.useFakeTimers(); relays.behaviour.clear(); relays.down.clear(); });
afterEach(() => { vi.useRealTimers(); });

describe("search relays and the answered totals", () => {
  it("no search relay finishing is unanswered: the search was not carried out", async () => {
    all("silent");
    const { found, unanswered } = await search();
    expect(found).toEqual([]);
    expect(unanswered).toBe(true);
  });

  it("every search relay failing is unanswered", async () => {
    all("throws");
    expect((await search()).unanswered).toBe(true);
  });

  it("a search relay that finished with nothing is an answer: there are no results", async () => {
    all("empty");
    const { found, unanswered } = await search();
    expect(found).toEqual([]);
    expect(unanswered).toBe(false);
  });

  it("one search relay finishing is enough", async () => {
    all("silent");
    relays.behaviour.set(URLS[1], "empty");
    expect((await search()).unanswered).toBe(false);
  });

  it("results are an answer", async () => {
    all("silent");
    relays.behaviour.set(URLS[2], "found");
    const { found, unanswered } = await search();
    expect(found).toHaveLength(1);
    expect(unanswered).toBe(false);
  });
});

// One search relay that never came up held every search for its whole limit:
// thirteen seconds for the first, eight for each one after.
describe("a search relay that is down", () => {
  /** Run a people search until it ends, and say when that was. */
  const timed = async () => {
    const started = Date.now();
    const mark = fetchMark();
    let took = -1;
    const done = searchUsers("vega").then((found) => { took = Date.now() - started; return found; });
    await vi.advanceTimersByTimeAsync(20_000);
    return { found: await done, took, unanswered: unansweredSince(mark) };
  };

  it("is not waited for once another has answered", async () => {
    all("found");
    relays.down.add(URLS[0]); relays.behaviour.set(URLS[0], "silent");
    const { found, took } = await timed();
    expect(found).toHaveLength(2);
    expect(took).toBe(1000);
  });

  it("nor when the answer is that there is nothing", async () => {
    all("empty");
    relays.down.add(URLS[0]); relays.behaviour.set(URLS[0], "silent");
    const { took, unanswered } = await timed();
    expect(took).toBe(1000);
    expect(unanswered).toBe(false);
  });

  it("a relay that is up keeps its time: it may hold what the quick one does not", async () => {
    all("empty");
    relays.behaviour.set(URLS[1], 5000);
    const { found, took } = await timed();
    expect(found).toHaveLength(1);
    expect(took).toBe(5000);
  });

  // Over Tor a relay that works may need seconds to connect, and the first answer took as long.
  it("has as long again as the first answer took", async () => {
    relays.down.add(URLS[0]); relays.behaviour.set(URLS[0], "silent");
    relays.behaviour.set(URLS[1], 3000);
    relays.down.add(URLS[2]); relays.behaviour.set(URLS[2], 5000);
    const { found, took } = await timed();
    expect(found).toHaveLength(2);
    expect(took).toBe(6000);
  });

  it("all of them down is still unanswered, after the whole limit", async () => {
    all("silent");
    URLS.forEach((url) => relays.down.add(url));
    const { took, unanswered } = await timed();
    expect(took).toBeGreaterThanOrEqual(8000);
    expect(unanswered).toBe(true);
  });
});
