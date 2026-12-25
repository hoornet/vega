import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The start goes on once the first relay is up. The built-in relay's catch-up
// does not: it marks everything up to now as synced, so what it did not ask
// for then is never fetched.

type Up = { url: string }[];
const net = vi.hoisted(() => ({ everyRelay: (_up: { url: string }[]) => {} }));
const sync = vi.hoisted(() => vi.fn(async (_pubkey: string, _follows: string[]) => {}));
const relaysToAsk = vi.hoisted(() => vi.fn());
const getNDK = vi.hoisted(() => () => ({ pool: { relays: new Map() }, connect: async () => {} }));
vi.mock("../lib/nostr", () => ({
  getNDK,
  isLocalRelayUrl: () => false, builtInRelayTest: () => (url: string) => url.startsWith("ws://127."), isPoolSilent: () => false, resetNDK: vi.fn(async () => {}),
  connectToRelays: async () => {}, relaysToAsk,
  ensureConnected: vi.fn(), fetchGlobalFeed: vi.fn(), fetchBatchEngagement: vi.fn(), fetchTrendingCandidates: vi.fn(),
}));
vi.mock("../lib/localRelay", () => ({ isLocalRelayEnabled: () => true, connectLocalRelay: async () => {}, syncToLocalRelay: sync }));
vi.mock("../lib/feedDiagnostics", () => ({ diagWrapFetch: (f: unknown) => f, logDiag: vi.fn(), startRelaySnapshots: vi.fn(), startDiagFileFlusher: vi.fn(), getRelayStates: () => [] }));
vi.mock("../lib/db", () => ({ dbLoadFeed: vi.fn(), dbSaveNotes: vi.fn() }));
const user = vi.hoisted(() => ({ pubkey: "me", follows: [] as string[] }));
vi.mock("./user", () => ({ useUserStore: { getState: () => user } }));

const NETWORK = "wss://a.example/", BUILT_IN = "ws://127.0.0.1:4869/";

/** A start of the app: the store connects once. */
async function start() {
  vi.resetModules();
  const { useFeedStore } = await import("./feed");
  await useFeedStore.getState().connect();
  return useFeedStore;
}
const relaysUp = async (...urls: string[]) => { net.everyRelay(urls.map((url) => ({ url }))); await vi.advanceTimersByTimeAsync(0); };

beforeEach(() => {
  vi.useFakeTimers();
  sync.mockClear();
  relaysToAsk.mockClear();
  user.follows = [];
  relaysToAsk.mockImplementation(() => new Promise<Up>((resolve) => { net.everyRelay = resolve; }));
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe("the start, with the built-in relay on", () => {
  it("is done before the catch-up, which waits for the whole relay list and takes the follow list of then", async () => {
    const useFeedStore = await start();
    expect(useFeedStore.getState().connected).toBe(true);
    expect(sync).not.toHaveBeenCalled();
    // Fifteen seconds for every relay, also once the first one is up. On whichever instance is
    // current: a reset in those seconds replaces it, and the old one's relays go down.
    expect(relaysToAsk.mock.calls[0]).toEqual([getNDK, 15_000, 15_000]);

    user.follows = ["someone"];
    await relaysUp(NETWORK, BUILT_IN);
    expect(sync).toHaveBeenCalledExactlyOnceWith("me", ["someone"]);
  });

  // It would mark the time since the last one as fetched, and fetch nothing.
  it.each([["no relay", []], ["only the built-in relay", [BUILT_IN]]])("does not catch up with %s there to ask", async (_who, up) => {
    await start();
    await relaysUp(...up);
    expect(sync).not.toHaveBeenCalled();
  });
});
