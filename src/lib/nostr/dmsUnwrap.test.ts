import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * A gift wrap that opens cleanly but isn't a NIP-17 chat message used to be
 * dropped in silence — the fetch worked, AUTH worked, decryption worked, and
 * Messages still showed nothing. Reported on #48 by someone testing with a bot
 * of their own. Own file because it needs the gift-wrap opener (`openGiftWrap`) mocked.
 */

const addToast = vi.fn();
const openWrap = vi.fn();

vi.mock("./unwrap", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./unwrap")>()),
  openGiftWrap: (...args: unknown[]) => openWrap(...args),
}));
vi.mock("./core", () => ({
  getNDK: () => ({ signer: {} }),
  fetchWithTimeout: vi.fn(async () => new Set()),
  getStoredRelayUrls: () => [],
  isLocalRelayUrl: () => false,
  isOutboxRelaysEnabled: () => false,
  stopSubscription: vi.fn(),
  withTimeout: async <T,>(p: Promise<T>) => p,
  FEED_TIMEOUT: 8000,
  SINGLE_TIMEOUT: 5000,
}));
vi.mock("../../stores/toast", () => ({
  useToastStore: { getState: () => ({ addToast }) },
}));

import { unwrapGiftWraps, clearDecryptedDMCache, inConversation } from "./dms";

const wrap = (id: string) => ({ id }) as never;

beforeEach(() => {
  addToast.mockClear();
  openWrap.mockReset();
  // Module-level and deliberately long-lived in production; every test must
  // start from empty or it inherits the previous one's decrypted messages.
  clearDecryptedDMCache();
});

describe("unwrapGiftWraps", () => {
  it("returns NIP-17 chat messages", async () => {
    openWrap.mockResolvedValue({ kind: 14, content: "hello" });
    const out = await unwrapGiftWraps([wrap("a")]);
    expect(out).toHaveLength(1);
    expect(addToast).not.toHaveBeenCalled();
  });

  it("names every unexpected kind when nothing readable came through", async () => {
    // The bot case: wraps open fine, but hold a kind Vega does not render.
    // Naming the kind is the whole point — it tells the sender what to fix and
    // tells us whether Vega should learn to read it.
    openWrap
      .mockResolvedValueOnce({ kind: 4 })
      .mockResolvedValueOnce({ kind: 1 })
      .mockResolvedValueOnce({ kind: 4 });
    const out = await unwrapGiftWraps([wrap("a"), wrap("b"), wrap("c")]);

    expect(out).toHaveLength(0);
    expect(addToast).toHaveBeenCalledTimes(1);
    const [message] = addToast.mock.calls[0];
    expect(message).toContain("kind 1, 4"); // deduped and sorted
    expect(message).toContain("14");
  });

  it("does not repeat the notice later in the same session", async () => {
    // The poller re-runs this every 60s; the same unreadable wraps come back
    // every time. Deliberately module-level state, so this test depends on the
    // one above having already fired.
    openWrap.mockResolvedValue({ kind: 4 });
    await unwrapGiftWraps([wrap("d")]);
    expect(addToast).not.toHaveBeenCalled();
  });

  it("stays quiet when at least one message did come through", async () => {
    // A single odd wrap alongside real messages is not worth interrupting for.
    openWrap
      .mockResolvedValueOnce({ kind: 14, content: "hi" })
      .mockResolvedValueOnce({ kind: 4 });
    const out = await unwrapGiftWraps([wrap("a"), wrap("b")]);
    expect(out).toHaveLength(1);
    expect(addToast).not.toHaveBeenCalled();
  });

  it("distinguishes an unreadable kind from a failed decryption", async () => {
    // Different causes, different fixes: one is the sender's, the other is a
    // missing signer permission.
    openWrap.mockRejectedValue(new Error("no permission"));
    await unwrapGiftWraps([wrap("a")]);
    expect(addToast.mock.calls[0][0]).toMatch(/couldn't decrypt/i);
  });

  // The decrypt toast is shown once per session, so each of these gets a
  // fresh copy of the module: after an earlier test has shown it, "no toast"
  // would pass whatever the code did.
  async function freshModule() {
    vi.resetModules();
    const dms = await import("./dms");
    const unwrap = await import("./unwrap");
    return { unwrap: dms.unwrapGiftWraps, Invalid: unwrap.InvalidGiftWrap };
  }

  it("does not blame the signer for a wrap that opened but held no valid message", async () => {
    // Asking the signer for more permissions cannot fix this one: it is
    // dropped like any other event that fails its checks.
    const { unwrap, Invalid } = await freshModule();
    openWrap.mockRejectedValue(new Invalid("not valid"));
    const out = await unwrap([wrap("a"), wrap("b")]);
    expect(out).toHaveLength(0);
    expect(addToast).not.toHaveBeenCalled();
  });

  it("still counts the wraps the signer could not decrypt beside invalid ones", async () => {
    const { unwrap, Invalid } = await freshModule();
    openWrap
      .mockRejectedValueOnce(new Invalid("not valid"))
      .mockRejectedValueOnce(new Error("no permission"));
    await unwrap([wrap("a"), wrap("b")]);
    expect(addToast).toHaveBeenCalledTimes(1);
    expect(addToast.mock.calls[0][0]).toMatch(/couldn't decrypt 1 message\./i);
  });
});

describe("unwrap concurrency", () => {
  /** Tracks how many unwraps are in flight at once. */
  function trackingUnwrap(delayMs = 5) {
    let inFlight = 0;
    let peak = 0;
    openWrap.mockImplementation(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, delayMs));
      inFlight--;
      return { kind: 14 };
    });
    return { peak: () => peak };
  }

  it("overlaps unwraps instead of doing them one at a time", async () => {
    // Each wrap costs two decrypts, and on a remote signer those are RPC
    // round-trips. Sequentially that is minutes for a full inbox. See #61.
    const { peak } = trackingUnwrap();
    await unwrapGiftWraps(Array.from({ length: 40 }, (_, i) => wrap(`w${i}`)));
    expect(peak()).toBeGreaterThan(1);
  });

  it("keeps the number in flight bounded", async () => {
    // Not Promise.all over the lot: a thousand concurrent requests at
    // someone's bunker is its own denial of service, and some rate-limit.
    const { peak } = trackingUnwrap();
    await unwrapGiftWraps(Array.from({ length: 200 }, (_, i) => wrap(`w${i}`)));
    expect(peak()).toBeLessThanOrEqual(8);
  });

  it("preserves message order across batch boundaries", async () => {
    let n = 0;
    openWrap.mockImplementation(async () => {
      const seq = n++;
      // Later items finish sooner, so anything relying on completion order
      // rather than input order will scramble.
      await new Promise((r) => setTimeout(r, Math.max(0, 20 - seq)));
      return { kind: 14, content: `msg-${seq}` };
    });

    const out = await unwrapGiftWraps(Array.from({ length: 20 }, (_, i) => wrap(`w${i}`)));
    expect(out.map((r) => (r as unknown as { content: string }).content))
      .toEqual(Array.from({ length: 20 }, (_, i) => `msg-${i}`));
  });

  it("still counts failures when they happen alongside successes in a batch", async () => {
    let n = 0;
    openWrap.mockImplementation(async () => {
      if (n++ % 2 === 0) throw new Error("nope");
      return { kind: 14 };
    });
    const out = await unwrapGiftWraps(Array.from({ length: 10 }, (_, i) => wrap(`w${i}`)));
    expect(out).toHaveLength(5);
    // Some came through, so no notice — the batch shape must not change that.
    expect(addToast).not.toHaveBeenCalled();
  });
});

describe("decrypted message cache", () => {
  it("does not decrypt the same wrap twice", async () => {
    // The second visit to Messages re-fetches the same wraps. With a remote
    // signer, re-opening them costs two RPC round-trips each for no new
    // information. See #61.
    openWrap.mockResolvedValue({ kind: 14, content: "hi" });
    const wraps = [wrap("a"), wrap("b"), wrap("c")];

    const first = await unwrapGiftWraps(wraps);
    expect(openWrap).toHaveBeenCalledTimes(3);

    const second = await unwrapGiftWraps(wraps);
    expect(openWrap).toHaveBeenCalledTimes(3); // unchanged
    expect(second).toEqual(first);
  });

  it("still opens wraps it has not seen before", async () => {
    openWrap.mockResolvedValue({ kind: 14 });
    await unwrapGiftWraps([wrap("a")]);
    openWrap.mockClear();

    const out = await unwrapGiftWraps([wrap("a"), wrap("b")]);
    expect(openWrap).toHaveBeenCalledTimes(1); // only the new one
    expect(out).toHaveLength(2);
  });

  it("does not cache a failure, so granting permission and retrying works", async () => {
    // A decrypt failure is usually a missing signer permission. Caching it
    // would make the retry-after-granting look broken.
    openWrap.mockRejectedValueOnce(new Error("no permission"));
    await unwrapGiftWraps([wrap("a")]);

    openWrap.mockResolvedValue({ kind: 14, content: "now readable" });
    const out = await unwrapGiftWraps([wrap("a")]);
    expect(out).toHaveLength(1);
  });

  it("forgets everything when the identity changes", async () => {
    // Keyed by wrap id, which says nothing about whose messages they are.
    // Without this, switching accounts would show the previous account's
    // decrypted messages to the new one.
    openWrap.mockResolvedValue({ kind: 14, content: "account A" });
    await unwrapGiftWraps([wrap("a")]);

    clearDecryptedDMCache();
    openWrap.mockClear();

    await unwrapGiftWraps([wrap("a")]);
    expect(openWrap).toHaveBeenCalledTimes(1); // decrypted again, as the new identity
  });
});

describe("inConversation", () => {
  const me = "a".repeat(64), bob = "b".repeat(64), carol = "c".repeat(64);
  it("holds Bob's messages and yours to Bob", () => {
    expect(inConversation({ pubkey: bob, tags: [["p", me]] }, me, bob)).toBe(true);
    expect(inConversation({ pubkey: me, tags: [["p", bob]] }, me, bob)).toBe(true);
  });
  it("holds nobody else's", () => {
    expect(inConversation({ pubkey: carol, tags: [["p", bob]] }, me, bob)).toBe(false);
    expect(inConversation({ pubkey: me, tags: [["p", carol]] }, me, bob)).toBe(false);
  });
});
