import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The start goes on once the first relay is up. The built-in relay's catch-up
// does not: it marks everything up to now as synced, so what it did not ask
// for then is never fetched.

const net = vi.hoisted(() => ({ everyRelay: () => {} }));
const sync = vi.hoisted(() => vi.fn(async (_pubkey: string, _follows: string[]) => {}));
const relaysToAsk = vi.hoisted(() => vi.fn());
vi.mock("../lib/nostr", () => ({
  getNDK: () => ({ pool: { relays: new Map() }, connect: async () => {} }),
  isLocalRelayUrl: () => false, isPoolSilent: () => false, resetNDK: vi.fn(async () => {}),
  connectToRelays: async () => {}, relaysToAsk,
  ensureConnected: vi.fn(), fetchGlobalFeed: vi.fn(), fetchBatchEngagement: vi.fn(), fetchTrendingCandidates: vi.fn(),
}));
vi.mock("../lib/localRelay", () => ({ isLocalRelayEnabled: () => true, connectLocalRelay: async () => {}, syncToLocalRelay: sync }));
vi.mock("../lib/feedDiagnostics", () => ({ diagWrapFetch: (f: unknown) => f, logDiag: vi.fn(), startRelaySnapshots: vi.fn(), startDiagFileFlusher: vi.fn(), getRelayStates: () => [] }));
vi.mock("../lib/db", () => ({ dbLoadFeed: vi.fn(), dbSaveNotes: vi.fn() }));
const user = vi.hoisted(() => ({ pubkey: "me", follows: [] as string[] }));
vi.mock("./user", () => ({ useUserStore: { getState: () => user } }));

import { useFeedStore } from "./feed";

beforeEach(() => {
  vi.useFakeTimers();
  relaysToAsk.mockImplementation(() => new Promise<void>((resolve) => { net.everyRelay = resolve; }));
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe("the start, with the built-in relay on", () => {
  it("is done before the catch-up, which waits for the whole relay list and takes the follow list of then", async () => {
    await useFeedStore.getState().connect();
    expect(useFeedStore.getState().connected).toBe(true);
    expect(sync).not.toHaveBeenCalled();
    // Fifteen seconds for every relay, also once the first one is up.
    expect(relaysToAsk.mock.calls[0].slice(1)).toEqual([15_000, 15_000]);

    user.follows = ["someone"];
    net.everyRelay();
    await vi.advanceTimersByTimeAsync(0);
    expect(sync).toHaveBeenCalledExactlyOnceWith("me", ["someone"]);
  });
});
