import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import NDK, { NDKNip46Signer, NDKNostrRpc, NDKRelay, NDKSubscription, type NDKRelaySet } from "@nostr-dev-kit/ndk";
import {
  connectWithTimeout,
  loginWithTimeout,
  reconnectWithTimeout,
  NIP46_APPROVAL_TIMEOUT_MS,
  NIP46_RELAY_WAIT_MS,
  NIP46_NO_RELAY_MESSAGE,
  namesNoRelay,
  acceptSecretEchoAsAck,
  forgetPendingClientKey,
  pendingClientKeyFor,
  rememberPendingClientKey,
  explainBunkerConnectError,
} from "./nip46";

/**
 * Minimal stand-in for NDKNip46Signer: only `secret` and `rpc.parseEvent` are
 * touched by acceptSecretEchoAsAck. `parsed` is what the real parseEvent would
 * return after decrypting the bunker's reply.
 */
function fakeSigner(secret: string | null, parsed: unknown) {
  return {
    secret,
    rpc: { parseEvent: async () => parsed },
  } as unknown as NDKNip46Signer;
}

const anyEvent = {} as never;

/** The emitter half of a signer: what `connectOnce` listens to. */
function emitter() {
  const listeners = new Set<() => void>();
  return {
    on: (_: string, fn: () => void) => void listeners.add(fn),
    off: (_: string, fn: () => void) => void listeners.delete(fn),
    askUser: () => listeners.forEach((fn) => fn()),
    listeners,
  };
}

describe("acceptSecretEchoAsAck", () => {
  it("rewrites a secret echo into the ack NDK insists on", async () => {
    const signer = fakeSigner("s3cret", { id: "1", result: "s3cret" });
    acceptSecretEchoAsAck(signer);

    const parsed = await signer.rpc.parseEvent(anyEvent);
    expect((parsed as { result: string }).result).toBe("ack");
  });

  it("leaves a plain ack alone", async () => {
    const signer = fakeSigner("s3cret", { id: "1", result: "ack" });
    acceptSecretEchoAsAck(signer);

    const parsed = await signer.rpc.parseEvent(anyEvent);
    expect((parsed as { result: string }).result).toBe("ack");
  });

  it("leaves real errors alone so they still surface to the user", async () => {
    const signer = fakeSigner("s3cret", { id: "1", result: undefined, error: "Unknown client" });
    acceptSecretEchoAsAck(signer);

    const parsed = await signer.rpc.parseEvent(anyEvent);
    expect((parsed as { result?: string }).result).toBeUndefined();
    expect((parsed as { error: string }).error).toBe("Unknown client");
  });

  it("does not rewrite an inbound request that happens to carry the secret", async () => {
    const signer = fakeSigner("s3cret", { id: "1", method: "ping", params: [], result: "s3cret" });
    acceptSecretEchoAsAck(signer);

    const parsed = await signer.rpc.parseEvent(anyEvent);
    expect((parsed as { result: string }).result).toBe("s3cret");
  });

  it("is a no-op when the bunker:// URI carried no secret", async () => {
    const signer = fakeSigner(null, { id: "1", result: "whatever" });
    const original = signer.rpc.parseEvent;
    acceptSecretEchoAsAck(signer);

    expect(signer.rpc.parseEvent).toBe(original);
  });
});

describe("pending client key", () => {
  beforeEach(() => forgetPendingClientKey());

  it("reuses the key when the same bunker URI is retried", () => {
    rememberPendingClientKey("bunker://abc?secret=s1", "aa".repeat(32));
    expect(pendingClientKeyFor("bunker://abc?secret=s1")).toBe("aa".repeat(32));
  });

  it("issues a fresh identity for a newly generated URI", () => {
    rememberPendingClientKey("bunker://abc?secret=s1", "aa".repeat(32));
    expect(pendingClientKeyFor("bunker://abc?secret=s2")).toBeUndefined();
  });

  it("survives a corrupted localStorage entry", () => {
    localStorage.setItem("wrystr_nip46_pending_client_key", "{not json");
    expect(pendingClientKeyFor("bunker://abc?secret=s1")).toBeUndefined();
  });

  it("ignores a stored key that is not a 32-byte hex key", () => {
    rememberPendingClientKey("bunker://abc?secret=s1", "nope");
    expect(pendingClientKeyFor("bunker://abc?secret=s1")).toBeUndefined();
  });
});

describe("acceptSecretEchoAsAck idempotency", () => {
  it("does not stack a second wrapper when restore and switch both hook the same rpc", async () => {
    const signer = fakeSigner("s3cret", { id: "1", result: "s3cret" });
    acceptSecretEchoAsAck(signer);
    const afterFirst = signer.rpc.parseEvent;

    acceptSecretEchoAsAck(signer);
    expect(signer.rpc.parseEvent).toBe(afterFirst);

    // ...and the single wrapper still does its job.
    const parsed = await signer.rpc.parseEvent(anyEvent);
    expect((parsed as { result: string }).result).toBe("ack");
  });
});

describe("connectWithTimeout", () => {
  function signerThatConnects(result: unknown, delayMs = 0) {
    return {
      ...emitter(),
      blockUntilReady: () => new Promise((resolve) => setTimeout(() => resolve(result), delayMs)),
    } as unknown as NDKNip46Signer;
  }

  it("resolves with the user when the bunker answers", async () => {
    const user = { pubkey: "ab".repeat(32) };
    await expect(connectWithTimeout(signerThatConnects(user))).resolves.toBe(user);
  });

  it("rejects once the bunker stays silent past the deadline", async () => {
    // A bunker that is offline leaves blockUntilReady pending forever — neither
    // resolving nor rejecting. Restore and switch used to await that directly,
    // hanging the account switch with no error (#47).
    const silent = { ...emitter(), blockUntilReady: () => new Promise(() => {}) } as unknown as NDKNip46Signer;
    await expect(connectWithTimeout(silent, { timeoutMs: 20 })).rejects.toThrow(/didn't respond/);
  });

  it("surfaces the bunker's own rejection rather than masking it as a timeout", async () => {
    const refused = {
      ...emitter(),
      blockUntilReady: () => Promise.reject(new Error("Unknown client")),
    } as unknown as NDKNip46Signer;
    await expect(connectWithTimeout(refused, { timeoutMs: 5000 })).rejects.toThrow("Unknown client");
  });
});

describe("explainBunkerConnectError", () => {
  it("explains 'Unknown client' instead of passing it through", () => {
    // Measured against a real Bunker46: this single message covers a spent
    // secret, an expired one, and a signer restart that dropped the in-memory
    // pending-secret map. We hit all three in one afternoon of testing.
    const msg = explainBunkerConnectError(new Error("Unknown client"));
    expect(msg).toMatch(/single-use|no longer valid/i);
    expect(msg).toMatch(/generate a fresh/i);
    expect(msg).not.toBe("Unknown client");
  });

  it("keeps the timeout message, which already says the useful thing", () => {
    const original = "Remote signer didn't respond within 15 seconds. Check your connection.";
    expect(explainBunkerConnectError(new Error(original))).toBe(original);
  });

  it("names the signer when it refused on permissions", () => {
    const msg = explainBunkerConnectError(new Error("Permission denied for sign_event kind:22242"));
    expect(msg).toMatch(/your signer refused/i);
    expect(msg).toContain("kind:22242");
  });

  it("never renders 'undefined' when the bunker replied without an error", () => {
    // NDK rejects with the raw `error` field, which is undefined on a bunker
    // reply that carried none — the original #17 symptom.
    expect(explainBunkerConnectError(undefined)).not.toMatch(/undefined/);
    expect(explainBunkerConnectError(undefined)).toMatch(/rejected the connection/i);
  });
});

describe("connectWithTimeout retries", () => {
  /** A signer whose blockUntilReady resolves, rejects, or hangs, per call. */
  function scriptedSigner(script: Array<"hang" | "ok" | Error>) {
    let call = 0;
    const calls = () => call;
    const signer = {
      ...emitter(),
      blockUntilReady: () => {
        const step = script[call++];
        if (step === "hang") return new Promise(() => {});
        if (step === "ok") return Promise.resolve({ pubkey: "aa".repeat(32) });
        return Promise.reject(step);
      },
    } as unknown as NDKNip46Signer;
    return { signer, calls };
  }

  it("re-sends the request when the first attempt goes unanswered", async () => {
    // The signer's subscription drops and re-subscribes periodically; a request
    // published into that window is never seen. The second one usually is.
    vi.useFakeTimers();
    try {
      const { signer, calls } = scriptedSigner(["hang", "ok"]);
      const promise = connectWithTimeout(signer, { timeoutMs: 1000, attempts: 2 });
      await vi.advanceTimersByTimeAsync(1100);
      await expect(promise).resolves.toMatchObject({ pubkey: "aa".repeat(32) });
      expect(calls()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up after the configured number of attempts", async () => {
    vi.useFakeTimers();
    try {
      const { signer, calls } = scriptedSigner(["hang", "hang"]);
      const promise = connectWithTimeout(signer, { timeoutMs: 1000, attempts: 2 });
      const settled = promise.catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(2200);
      const err = await settled;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/didn't respond/);
      expect(calls()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry a signer that actually answered no", async () => {
    // An expired link or a refused permission fails identically the second
    // time. Retrying it would only double the wait before telling the user
    // something they can act on.
    const { signer, calls } = scriptedSigner([new Error("Unknown client")]);
    await expect(connectWithTimeout(signer, { timeoutMs: 1000, attempts: 2 })).rejects.toThrow("Unknown client");
    expect(calls()).toBe(1);
  });

  it("still honours a single-attempt caller", async () => {
    vi.useFakeTimers();
    try {
      const { signer, calls } = scriptedSigner(["hang", "ok"]);
      const promise = connectWithTimeout(signer, { timeoutMs: 1000, attempts: 1 });
      const settled = promise.catch((e) => e);
      await vi.advanceTimersByTimeAsync(1100);
      await settled;
      expect(calls()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a signer that asks its user", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** Never answers unless told to; counts the connect requests sent. */
  function askingSigner(secret?: string) {
    const events = emitter();
    let calls = 0;
    let answer: { resolve: (u: unknown) => void; reject: (e: unknown) => void } | null = null;
    const signer = {
      ...events,
      secret,
      blockUntilReady: () => {
        calls++;
        return new Promise((resolve, reject) => (answer = { resolve, reject }));
      },
    } as unknown as NDKNip46Signer;
    return { signer, events, calls: () => calls, approve: () => answer!.resolve({ pubkey: "aa" }), refuse: (e: unknown) => answer!.reject(e) };
  }

  it("is waited for past the time limit, without sending the request again", async () => {
    // Sent again, the one-time secret is spent and the signer refuses: the login
    // failed at 15 seconds with the approval still on the signer's screen.
    const s = askingSigner("once");
    const onApproval = vi.fn();
    const promise = connectWithTimeout(s.signer, { timeoutMs: 1000, attempts: 2, onApproval });
    s.events.askUser();
    await vi.advanceTimersByTimeAsync(20000);
    expect(s.calls()).toBe(1);
    expect(onApproval).toHaveBeenCalledTimes(1);
    s.approve();
    await expect(promise).resolves.toEqual({ pubkey: "aa" });
    expect(s.events.listeners.size).toBe(0);
  });

  it("is not waited for for good, however often it says so", async () => {
    const s = askingSigner("once");
    const settled = connectWithTimeout(s.signer, { timeoutMs: 1000, attempts: 2 }).catch((e: unknown) => e);
    s.events.askUser();
    await vi.advanceTimersByTimeAsync(NIP46_APPROVAL_TIMEOUT_MS - 10);
    s.events.askUser();
    await vi.advanceTimersByTimeAsync(20);
    expect(explainBunkerConnectError(await settled)).toMatch(/asked for approval and none came/);
    expect(s.calls()).toBe(1);
    expect(s.events.listeners.size).toBe(0);
  });

  it("is not asked a second time at a reconnect its user turned down", async () => {
    const s = askingSigner("once");
    const settled = reconnectWithTimeout(s.signer, { timeoutMs: 1000 }).catch((e: unknown) => e);
    s.events.askUser();
    s.refuse("Not authorized");
    expect(await settled).toBe("Not authorized");
    expect(s.calls()).toBe(1);
  });
});

describe("reconnectWithTimeout", () => {
  /** What each `connect` carried as the secret, and how each one ends. */
  function reconnecting(secret: string | undefined, script: Array<"hang" | "ok" | unknown>) {
    const sent: Array<string | null | undefined> = [];
    const signer = {
      ...emitter(),
      secret,
      blockUntilReady() {
        sent.push((signer as { secret?: string | null }).secret);
        const step = script[sent.length - 1];
        if (step === "hang") return new Promise(() => {});
        return step === "ok" ? Promise.resolve({ pubkey: "aa" }) : Promise.reject(step);
      },
    };
    return { signer: signer as unknown as NDKNip46Signer, sent };
  }

  it("sends the secret first, as it always did, and once when that is taken", async () => {
    const { signer, sent } = reconnecting("once", ["ok"]);
    await expect(reconnectWithTimeout(signer)).resolves.toBeTruthy();
    expect(sent).toEqual(["once"]);
    expect(signer.secret).toBe("once");
  });

  it("goes without the secret when the signer refuses it as spent (Signet)", async () => {
    const { signer, sent } = reconnecting("once", ["Not authorized", "ok", "ok"]);
    await expect(reconnectWithTimeout(signer)).resolves.toBeTruthy();
    expect(sent).toEqual(["once", undefined]);
    // And stays without it for the session: switching back is one request.
    await reconnectWithTimeout(signer);
    expect(sent).toEqual(["once", undefined, undefined]);
  });

  it("goes without the secret when the signer ignores it as spent (nsec.app)", async () => {
    vi.useFakeTimers();
    try {
      const { signer, sent } = reconnecting("once", ["hang", "ok"]);
      const promise = reconnectWithTimeout(signer, { timeoutMs: 1000 });
      await vi.advanceTimersByTimeAsync(1100);
      await expect(promise).resolves.toBeTruthy();
      expect(sent).toEqual(["once", undefined]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the secret and says why when neither is taken", async () => {
    const { signer, sent } = reconnecting("once", ["Unknown client", "Connection revoked"]);
    await expect(reconnectWithTimeout(signer)).rejects.toBe("Connection revoked");
    expect(sent).toEqual(["once", undefined]);
    expect(signer.secret).toBe("once");
  });

  it("asks once when there is no secret and the signer says no", async () => {
    const { signer, sent } = reconnecting(undefined, ["Not authorized"]);
    await expect(reconnectWithTimeout(signer)).rejects.toBe("Not authorized");
    expect(sent).toEqual([undefined]);
  });
});

// Real NDK up to the request it would publish: an upgrade that builds `connect`
// elsewhere fails here, not as "Unknown" on someone's signer.
describe("Vega's name in `connect`", () => {
  const BUNKER = "ab".repeat(32);
  let sent: Array<{ method: string; params: string[] }>;
  let answer: (connects: number) => { result: string; error?: string } | null;

  beforeEach(() => {
    sent = [];
    answer = () => ({ result: "ack" });
    vi.spyOn(NDKNostrRpc.prototype, "subscribe").mockResolvedValue({ stop() {} } as never);
    // The relay in the link is up, so nothing waits for it (#312); this is about what `connect` carries.
    vi.spyOn(NDKRelay.prototype, "connected", "get").mockReturnValue(true);
    vi.spyOn(NDKNostrRpc.prototype, "sendRequest").mockImplementation((_to, method, params = [], _kind, cb) => {
      sent.push({ method, params });
      const connects = sent.filter((r) => r.method === "connect").length;
      const response =
        method === "connect" ? answer(connects) : { result: method === "get_public_key" ? BUNKER : "null" };
      if (response) cb?.(response as never);
      return new Promise(() => {});
    });
  });
  afterEach(() => vi.restoreAllMocks());

  const link = (secret?: string) =>
    NDKNip46Signer.bunker(
      new NDK({ enableOutboxModel: false }),
      `bunker://${BUNKER}?relay=wss%3A%2F%2Frelay.example${secret ? `&secret=${secret}` : ""}`,
    );
  const connects = () => sent.filter((r) => r.method === "connect").map((r) => r.params);
  const about = JSON.stringify({ name: "Vega", url: "https://veganostr.com" });

  it("is in the fourth place on a login, with no permissions asked for", async () => {
    await loginWithTimeout(link("once"));
    expect(connects()).toEqual([["", "once", "", about]]);
    // Nothing else is touched.
    expect(sent.filter((r) => r.method !== "connect").every((r) => r.params.length === 0)).toBe(true);
  });

  it("is left out when the link has no secret: Amber reads an empty one as any app without", async () => {
    await loginWithTimeout(link());
    expect(connects()).toEqual([[""]]);
  });

  it("is sent again with a login that went unanswered", async () => {
    answer = (n) => (n === 1 ? null : { result: "ack" });
    await loginWithTimeout(link("once"), { timeoutMs: 20 });
    expect(connects()).toEqual([["", "once", "", about], ["", "once", "", about]]);
  });

  it("is not sent on a reconnect, where Amber would put it over a name its user chose", async () => {
    const signer = link("once");
    await loginWithTimeout(signer);
    sent = [];
    await reconnectWithTimeout(signer);
    expect(connects()).toEqual([[BUNKER, "once"]]);
  });

  it("is not left on a signer whose login failed", async () => {
    const signer = link("once");
    answer = () => ({ result: "error", error: "Unknown client" });
    await expect(loginWithTimeout(signer)).rejects.toBe("Unknown client");
    sent = [];
    answer = () => ({ result: "ack" });
    await connectWithTimeout(signer);
    expect(connects()).toEqual([["", "once"]]);
  });
});

describe("a bunker link with a relay that is down (#312)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  interface FakeRelay { url: string; connected: boolean; subscribe: ReturnType<typeof vi.fn> }
  const relay = (url: string, connected: boolean): FakeRelay => ({ url, connected, subscribe: vi.fn() });
  const user = { pubkey: "cd".repeat(32) };

  /**
   * NDK's part, as far as it matters here. NDK reads the relay set once, as it subscribes. The
   * subscription is ready (its EOSE) when every relay in it has answered, or two that are half the
   * relays up; with one of two relays up neither happens. This stand-in is stricter: ready once
   * every relay in its set is up (`bringUp` checks again), or never with `answers: false`. Then
   * `connect` goes out, counted by `connects`. `moveTo` stands for `switch_relays`: NDK builds a
   * new set and subscribes again before the login is over.
   */
  function signerWith(relays: FakeRelay[], { moveTo, answers = true }: { moveTo?: FakeRelay[]; answers?: boolean } = {}) {
    const subscribedTo: string[][] = [];
    const sub = { filters: [{ kinds: [24133] }], relayFilters: new Map<string, unknown>() };
    const waiting: Array<() => boolean> = [];
    let connects = 0;
    const rpc = {
      relaySet: { relays: new Set(relays) },
      subscribe: () => {
        const set = [...rpc.relaySet.relays];
        subscribedTo.push(set.map((r) => r.url));
        for (const r of set) sub.relayFilters.set(r.url, sub.filters);
        return new Promise((resolve) => {
          const check = () => {
            if (!answers || !set.every((r) => r.connected)) return false;
            resolve(sub);
            return true;
          };
          if (!check()) waiting.push(check);
        });
      },
    };
    const signer = {
      ...emitter(),
      rpc,
      blockUntilReady: async () => {
        await signer.rpc.subscribe();
        if (moveTo) {
          rpc.relaySet = { relays: new Set(moveTo) };
          await signer.rpc.subscribe();
        }
        connects++;
        return user;
      },
    };
    const bringUp = (r: FakeRelay) => {
      r.connected = true;
      for (const check of waiting.splice(0)) if (!check()) waiting.push(check);
    };
    return { signer: signer as unknown as NDKNip46Signer, rpc, subscribedTo, sub, bringUp, connects: () => connects };
  }

  async function connect(signer: NDKNip46Signer) {
    const started = Date.now();
    const outcome = connectWithTimeout(signer, { attempts: 1 }).then(
      (result) => ({ result, ms: Date.now() - started }),
      (error: Error) => ({ error, ms: Date.now() - started }),
    );
    await vi.advanceTimersByTimeAsync(20_000);
    return outcome;
  }

  it.each([["last", false], ["first", true]])("asks the signer without it, listed %s", async (_where, first) => {
    const up = relay("wss://up.example/", true), down = relay("wss://down.example/", false);
    const { signer, rpc, subscribedTo, sub } = signerWith(first ? [down, up] : [up, down]);
    const outcome = await connect(signer);
    expect(outcome).toMatchObject({ result: user });
    // The moment the start gives the others, and no more.
    expect(outcome.ms).toBeGreaterThanOrEqual(1200);
    expect(outcome.ms).toBeLessThan(1500);
    expect(subscribedTo).toEqual([[up.url]]);
    // Back in the set requests go to, and given the subscription for when it comes up.
    expect([...rpc.relaySet.relays]).toEqual(expect.arrayContaining([up, down]));
    expect(down.subscribe).toHaveBeenCalledWith(sub, sub.filters);
    expect(up.subscribe).not.toHaveBeenCalled();
  });

  it("keeps every relay of the link in the set requests go to while the subscription waits", async () => {
    // The relay that is up dropped before its EOSE: NDK may never finish that subscription.
    const up = relay("wss://up.example/", true), down = relay("wss://down.example/", false);
    const { signer, rpc, subscribedTo } = signerWith([up, down], { answers: false });
    const outcome = await connect(signer);
    expect(outcome).toMatchObject({ error: expect.objectContaining({ message: expect.stringMatching(/didn't respond/) }) });
    expect(subscribedTo).toEqual([[up.url]]);
    expect([...rpc.relaySet.relays]).toEqual([up, down]);
  });

  it("does not let an attempt that timed out send `connect` once its relays come", async () => {
    const a = relay("wss://a.example/", false), b = relay("wss://b.example/", false);
    const { signer, subscribedTo, bringUp, connects } = signerWith([a, b]);
    // Nothing up within the wait, so the first attempt subscribes on both, then runs out of time.
    setTimeout(() => bringUp(a), NIP46_RELAY_WAIT_MS + 1000);
    setTimeout(() => bringUp(b), 30_000);
    const outcome = connectWithTimeout(signer, { attempts: 2, timeoutMs: NIP46_RELAY_WAIT_MS + 3000 });
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(outcome).resolves.toBe(user);
    // The second leaves the one still down out.
    expect(subscribedTo).toEqual([[a.url, b.url], [a.url]]);
    expect(connects()).toBe(1);
    // The first attempt's subscription is ready now, and nothing follows from it.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(connects()).toBe(1);
  });

  it("opens no subscription for an attempt that ran out while its relays were waited for", async () => {
    const a = relay("wss://a.example/", false), b = relay("wss://b.example/", false);
    const { signer, subscribedTo, bringUp, connects } = signerWith([a, b]);
    // One relay comes during the wait, after the attempt's own limit.
    setTimeout(() => bringUp(a), 3000);
    const outcome = connectWithTimeout(signer, { attempts: 1, timeoutMs: 2000 }).catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(NIP46_RELAY_WAIT_MS + 20_000);
    expect(await outcome).toMatchObject({ message: expect.stringMatching(/didn't respond/) });
    expect(subscribedTo).toEqual([]);
    expect(connects()).toBe(0);
  });

  it("does not wait for a link that names no relay", async () => {
    const { signer, subscribedTo } = signerWith([]);
    expect(await connect(signer)).toMatchObject({ result: user, ms: 0 });
    expect(subscribedTo).toEqual([[]]);
  });

  it("does not wait when every relay is up", async () => {
    const a = relay("wss://a.example/", true), b = relay("wss://b.example/", true);
    const { signer, subscribedTo } = signerWith([a, b]);
    expect(await connect(signer)).toMatchObject({ result: user, ms: 0 });
    expect(subscribedTo).toEqual([[a.url, b.url]]);
  });

  it("waits for a relay that comes up in its moment, and leaves nothing out", async () => {
    const a = relay("wss://a.example/", true), b = relay("wss://b.example/", false);
    setTimeout(() => (b.connected = true), 600);
    const { signer, subscribedTo } = signerWith([a, b]);
    const outcome = await connect(signer);
    expect(outcome).toMatchObject({ result: user });
    expect(outcome.ms).toBeLessThan(800);
    expect(subscribedTo).toEqual([[a.url, b.url]]);
    expect(b.subscribe).not.toHaveBeenCalled();
  });

  it("leaves the set alone when no relay is up, so `connect` never goes to relays NDK picks", async () => {
    const a = relay("wss://a.example/", false), b = relay("wss://b.example/", false);
    const { signer, rpc, subscribedTo } = signerWith([a, b]);
    const outcome = await connect(signer);
    expect(outcome).toMatchObject({ error: expect.objectContaining({ message: expect.stringMatching(/didn't respond/) }) });
    expect(subscribedTo).toEqual([[a.url, b.url]]);
    expect([...rpc.relaySet.relays]).toEqual([a, b]);
    expect(NIP46_RELAY_WAIT_MS).toBeLessThan(15_000);
  });

  // The fakes above use NDK's names. This holds those names to NDK's own objects, so that an NDK
  // that keeps them elsewhere brings #312 back as a failing test, not as a login that hangs.
  it("finds the relay set, the relays and the subscription's filters where NDK keeps them", () => {
    vi.useRealTimers();
    const ndk = new NDK({ enableOutboxModel: false });
    const signer = NDKNip46Signer.bunker(
      ndk,
      `bunker://${"ab".repeat(32)}?relay=wss%3A%2F%2Frelay-a.invalid&relay=wss%3A%2F%2Frelay-b.invalid`,
    );
    const { relaySet } = signer.rpc as unknown as { relaySet?: NDKRelaySet };
    const relays = [...(relaySet?.relays ?? [])];
    try {
      expect(relays.map((r) => r.url)).toEqual(["wss://relay-a.invalid/", "wss://relay-b.invalid/"]);
      expect(typeof signer.rpc.subscribe).toBe("function");
      expect(relays[0]).toBeInstanceOf(NDKRelay);
      expect(typeof relays[0].connected).toBe("boolean");
      expect(typeof relays[0].subscribe).toBe("function");
      const sub = new NDKSubscription(ndk, { kinds: [24133] }, { relaySet });
      expect(sub).toHaveProperty("relayFilters");
      expect(sub.filters).toEqual([{ kinds: [24133] }]);
    } finally {
      for (const relay of relays) relay.disconnect();
    }
  });

  // The copy of the set, through NDK's own subscription: NDK has to take the set as it subscribes,
  // or the relay that is down is asked as well once the signer's set is put back.
  it("has NDK subscribe on the relays that are up only, and leaves the signer's set whole", async () => {
    vi.useRealTimers();
    const ndk = new NDK({ enableOutboxModel: false });
    const up = "wss://relay-a.invalid/", down = "wss://relay-b.invalid/";
    const signer = NDKNip46Signer.bunker(
      ndk,
      `bunker://${"ab".repeat(32)}?relay=wss%3A%2F%2Frelay-a.invalid&relay=wss%3A%2F%2Frelay-b.invalid`,
    );
    const rpc = signer.rpc as unknown as { relaySet: NDKRelaySet };
    const relaySet = rpc.relaySet;
    const relays = [...relaySet.relays];
    const connected = vi.spyOn(NDKRelay.prototype, "connected", "get").mockImplementation(function (this: NDKRelay) {
      return this.url === up;
    });
    const asked: string[] = [];
    const subscribe = vi.spyOn(NDKRelay.prototype, "subscribe").mockImplementation(function (this: NDKRelay) {
      asked.push(this.url);
    });
    try {
      // Nobody answers, so the subscription is never ready and the attempt runs out.
      await expect(connectWithTimeout(signer, { timeoutMs: 2000, attempts: 1 })).rejects.toThrow(/didn't respond/);
      expect(asked).toEqual([up]);
      expect(rpc.relaySet).toBe(relaySet);
      expect([...relaySet.relays].map((r) => r.url)).toEqual([up, down]);
    } finally {
      connected.mockRestore();
      subscribe.mockRestore();
      for (const relay of relays) relay.disconnect();
    }
  }, 10_000);

  it("does the same for the relays the signer moves the connection to", async () => {
    const a = relay("wss://a.example/", true);
    const c = relay("wss://c.example/", true), d = relay("wss://d.example/", false);
    const { signer, subscribedTo } = signerWith([a], { moveTo: [c, d] });
    expect(await connect(signer)).toMatchObject({ result: user });
    expect(subscribedTo).toEqual([[a.url], [c.url]]);
    expect(d.subscribe).toHaveBeenCalled();
  });
});

describe("a bunker link that names no relay", () => {
  const link = `bunker://${"ab".repeat(32)}?secret=once`;

  it("is refused at once, in words that say what is wrong", async () => {
    const signer = NDKNip46Signer.bunker(new NDK({ enableOutboxModel: false }), link);
    const started = Date.now();
    const error = await loginWithTimeout(signer).then(() => null, (e: Error) => e);
    expect(error?.message).toBe(NIP46_NO_RELAY_MESSAGE);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(explainBunkerConnectError(error)).toBe(NIP46_NO_RELAY_MESSAGE);
  });

  it("and so is a session saved from one, with or without its secret", async () => {
    const signer = NDKNip46Signer.bunker(new NDK({ enableOutboxModel: false }), link);
    const error = await reconnectWithTimeout(signer).then(() => null, (e: Error) => e);
    expect(error?.message).toBe(NIP46_NO_RELAY_MESSAGE);
    expect(signer.secret).toBe("once");
  });

  it("is not said of a link with a relay, a NIP-05 address before its lookup, or a signer with no list", () => {
    const ndk = new NDK({ enableOutboxModel: false });
    const withRelay = NDKNip46Signer.bunker(ndk, `bunker://${"ab".repeat(32)}?relay=wss%3A%2F%2Frelay.invalid&secret=once`);
    const nip05 = NDKNip46Signer.bunker(ndk, "someone@example.invalid");
    try {
      expect(namesNoRelay(NDKNip46Signer.bunker(ndk, link))).toBe(true);
      expect(namesNoRelay(withRelay)).toBe(false);
      expect(namesNoRelay(nip05)).toBe(false);
      // No list at all: NDK makes no pool of the signer's own and uses the main one.
      expect(namesNoRelay({ bunkerPubkey: "ab".repeat(32), relayUrls: undefined })).toBe(false);
    } finally {
      const { pool } = withRelay.rpc as unknown as { pool: { relays: Map<string, NDKRelay> } };
      for (const relay of pool.relays.values()) relay.disconnect();
    }
  });
});
