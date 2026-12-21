// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type NDK from "@nostr-dev-kit/ndk";

// How long Vega waits for its relays. NDK's `connect()` resolves only once
// every relay in the list is up, so one dead relay held the feed for fifteen
// seconds (Global) or four (Following), with the others up after 0.1 s.

import { connectToRelays, ensureConnected, getNDK, relaysToAsk } from "./core";

/** A pool whose relays come up at the given times, in milliseconds; null: never. */
function pool(upAt: Record<string, number | null>): NDK {
  const t0 = Date.now();
  const relays = new Map(Object.entries(upAt).map(([url, at]) => [url, { url, get connected() { return at !== null && Date.now() - t0 >= at; } }]));
  return { pool: { relays } } as unknown as NDK;
}

const A = "wss://a.example/", B = "wss://b.example/", BUILT_IN = "ws://127.0.0.1:4869/";

/** Who is asked, and how long that took to decide. */
async function settled(upAt: Record<string, number | null>, maxWaitMs = 4000) {
  const started = Date.now();
  let result: { asked: string[]; took: number } | null = null;
  void relaysToAsk(pool(upAt), maxWaitMs).then((up) => { result = { asked: up.map((r) => r.url), took: Date.now() - started }; });
  await vi.advanceTimersByTimeAsync(maxWaitMs + 200);
  return result!;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("relaysToAsk", () => {
  it("does not wait when every relay is up", async () => {
    expect(await settled({ [A]: 0, [B]: 0 })).toEqual({ asked: [A, B], took: 0 });
  });

  it("goes on without a relay that is down, a moment after the first one is up", async () => {
    const { asked, took } = await settled({ [A]: 100, [B]: null });
    expect(asked).toEqual([A]);
    expect(took).toBeGreaterThanOrEqual(1200);
    expect(took).toBeLessThan(1500);
  });

  it("takes along a relay that is a little slower, and waits no longer than for that", async () => {
    const { asked, took } = await settled({ [A]: 100, [B]: 900 });
    expect(asked).toEqual([A, B]);
    expect(took).toBeLessThan(1100);
  });

  // Over Tor the first relay takes seconds to come up, and so do the others.
  it("gives the others as long again as the first one took", async () => {
    const { asked, took } = await settled({ [A]: 3000, [B]: 5500 }, 15_000);
    expect(asked).toEqual([A, B]);
    expect(took).toBeLessThan(5700);
  });

  it("gives up at the limit when none comes up", async () => {
    expect(await settled({ [A]: null, [B]: null })).toEqual({ asked: [], took: 4000 });
  });

  // It is up with the network gone, so it cannot say that the network is there.
  it("does not take the built-in relay for the first one", async () => {
    const { asked, took } = await settled({ [BUILT_IN]: 0, [A]: 2000 });
    expect(asked).toEqual([BUILT_IN, A]);
    expect(took).toBeGreaterThanOrEqual(2000);
  });
});

describe("a wait that a reset crosses", () => {
  // `resetNDK` disconnects the old pool's relays and makes a new instance: the built-in relay's
  // catch-up, which waits up to fifteen seconds, was skipped for the session when that happened.
  it("ends on the relays of the instance that is current, when given a getter", async () => {
    let reset = false;
    const old = { pool: { relays: new Map([[A, { url: A, get connected() { return !reset; } }], [B, { url: B, connected: false }]]) } } as unknown as NDK;
    let instance = old;
    setTimeout(() => { reset = true; instance = pool({ [A]: 100, [B]: 100 }); }, 2000);
    const started = Date.now();
    let result: { asked: string[]; took: number } | null = null;
    void relaysToAsk(() => instance, 15_000, 15_000).then((up) => { result = { asked: up.map((r) => r.url), took: Date.now() - started }; });
    await vi.advanceTimersByTimeAsync(16_000);
    expect(result).toEqual({ asked: [A, B], took: 2100 });
  });
});

describe("a relay that is down does not hold up", () => {
  /** NDK as it is with a dead relay in the list: `connect()` never resolves. */
  const withDeadRelay = () => {
    const instance = getNDK();
    instance.connect = () => new Promise<void>(() => { /* never: one relay is down */ });
    vi.spyOn(instance.pool, "relays", "get").mockReturnValue(pool({ [A]: 100, [B]: null }).pool.relays);
  };
  const timed = async (what: () => Promise<unknown>) => {
    const started = Date.now();
    let took = -1;
    void what().then(() => { took = Date.now() - started; });
    await vi.advanceTimersByTimeAsync(20_000);
    return took;
  };

  it("the start", async () => {
    withDeadRelay();
    const took = await timed(connectToRelays);
    expect(took).toBeGreaterThanOrEqual(1200);
    expect(took).toBeLessThan(1500);
  });

  it("the first view that asks for a connection", async () => {
    withDeadRelay();
    let connected = false;
    const took = await timed(async () => { connected = await ensureConnected(); });
    expect(connected).toBe(true);
    expect(took).toBeGreaterThanOrEqual(1200);
    expect(took).toBeLessThan(1500);
  });
});
