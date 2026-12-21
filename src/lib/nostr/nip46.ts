import type { NDKFilter, NDKNip46Signer, NDKRelay, NDKRelaySet, NDKRpcResponse, NDKSubscription, NDKUser } from "@nostr-dev-kit/ndk";
import { debug } from "../debug";
import { settledRelays } from "./settle";

// Scratch slot for the NIP-46 *client* key of an in-flight bunker login. This is
// not the user's nsec — it only identifies Vega to the bunker. Retrying a failed
// login must reuse it: bunkers bind the one-shot bunker:// secret to the first
// client pubkey that presents it and answer every later one with "Unknown client".
// Keyed by URI so a freshly issued bunker:// URI still gets a fresh identity —
// reusing a client key whose connection was revoked is rejected just as hard.
export const NIP46_PENDING_CLIENT_KEY = "wrystr_nip46_pending_client_key";

const HEX_PRIVATE_KEY = /^[0-9a-f]{64}$/i;

// rpc objects already carrying the secret-echo hook, so re-hooking is a no-op.
const patchedRpcs = new WeakSet<object>();

// rpc objects whose subscribe already leaves out relays that are down. See listenPastRelaysThatAreDown.
const rpcsListeningPastDownRelays = new WeakSet<object>();

// The connect attempt in progress on each rpc, so that a subscription can tell it outlived its own.
const currentAttempt = new WeakMap<object, object>();

/**
 * How long the relays in a bunker:// link get to come up before the signer is asked without the
 * ones that have not, once one of them is up. The rest of the 15 seconds is the signer's.
 */
export const NIP46_RELAY_WAIT_MS = 5000;

/**
 * A bunker that is offline, unreachable, or simply never answers leaves
 * `blockUntilReady()` pending forever — it neither resolves nor rejects. Login
 * has always raced it against a timeout; restore and account-switch did not,
 * so an unreachable bunker hung the switch with no error and no way back.
 */
export const NIP46_CONNECT_TIMEOUT_MS = 15000;

/** How many times to send the `connect` request before giving up. See #51. */
export const NIP46_CONNECT_ATTEMPTS = 2;

/**
 * How long to wait once the signer has said a person is being asked (an
 * `auth_url` reply). Signet gives its user a minute to answer; a little more,
 * so that its own answer is the one that arrives.
 */
export const NIP46_APPROVAL_TIMEOUT_MS = 70000;

/** Marks our own timeout, so a retry can tell it apart from the signer saying no. */
const TIMED_OUT = Symbol("nip46-timeout");

function isTimeout(err: unknown): boolean {
  return !!(err as Error & { [TIMED_OUT]?: boolean })?.[TIMED_OUT];
}

/**
 * Listen for the signer's answers without waiting for a relay in the link that is down (#312).
 *
 * NDK's `rpc.subscribe` resolves on the subscription's EOSE, and its subscription ends early only
 * once two relays have answered. With two relays in a bunker:// link and one of them down, the one
 * that is up answers alone and the EOSE never comes, so `connect` is never sent. A second attempt
 * does not help: NDK marks itself as listening only after that EOSE, so it subscribes again and
 * waits again. The same happens when the signer moves the connection (`switch_relays`), on the
 * relays it names then, and with more relays in the link whenever only one of them is up.
 *
 * So the relays get the moment the start gives them (`settledRelays`), and the subscription starts
 * on a copy of the set without the ones still down. NDK reads the set once, as it subscribes, so
 * the set requests go to keeps every relay in the link. Once the subscription is ready the others
 * are given it too, and it goes out when such a relay is up. NDK does not try a relay of this pool
 * again after its first connection failed, but the next request does, since it goes to every relay
 * in the set: a relay that was down at login and up later is then listened on and written to like
 * the others. It costs the moment of waiting even where NDK was not stuck: three relays in the
 * link, two of them up.
 *
 * With no relay up the set stays as it is and the time limit decides. An empty one would let NDK
 * pick relays of its own, and the `connect` request would go to relays the link never named:
 * encrypted to the signer, but telling them which client is talking to which signer.
 *
 * An attempt that runs out while its relays are waited for subscribes to nothing. A subscription
 * that is ready only after its attempt is over (the attempt timed out with no relay up, then the
 * relays came) is not handed back: NDK would then send `connect` again, with a
 * one-time secret that the next attempt may already have used, and take that subscription for its
 * own. It is left open, not stopped: NDK can stop waiting with a relay still to send its EOSE, and
 * a stop then leaves that relay's part behind (the orphan subscriptions rule), in the signer's own
 * pool, which Vega's sweep does not cover. The answers it passes on a second time are ignored: NDK
 * takes the first, and `connectOnce` one approval request.
 */
function listenPastRelaysThatAreDown(signer: NDKNip46Signer): void {
  const rpc = signer.rpc;
  if (!rpc || typeof rpc.subscribe !== "function" || rpcsListeningPastDownRelays.has(rpc)) return;
  rpcsListeningPastDownRelays.add(rpc);

  const subscribe = rpc.subscribe.bind(rpc);
  // Private in NDK's types. Read at each call: `switch_relays` replaces it.
  const internals = rpc as unknown as { relaySet?: NDKRelaySet };
  rpc.subscribe = async (filter: NDKFilter) => {
    const attempt = currentAttempt.get(rpc);
    const relaySet = internals.relaySet;
    let down: NDKRelay[] = [];
    let ready: Promise<NDKSubscription>;
    if (!relaySet || relaySet.relays.size === 0) {
      ready = subscribe(filter);
    } else {
      const listed = () => Array.from(relaySet.relays);
      const up = await settledRelays(listed, () => true, NIP46_RELAY_WAIT_MS, 1200);
      // An attempt that ran out while its relays were waited for opens nothing.
      if (currentAttempt.get(rpc) !== attempt) return new Promise<NDKSubscription>(() => {});
      down = listed().filter((relay) => !relay.connected);
      if (up.length === 0 || down.length === 0 || internals.relaySet !== relaySet) {
        down = [];
        ready = subscribe(filter);
      } else {
        debug.warn(`[NIP-46] listening without ${down.map((relay) => relay.url).join(", ")} until it is up`);
        // A copy, not NDK's constructor: that one needs the NDK instance, which the rpc keeps private.
        const withoutDown = Object.assign(Object.create(Object.getPrototypeOf(relaySet)), relaySet, {
          relays: new Set(up),
        }) as NDKRelaySet;
        internals.relaySet = withoutDown;
        try {
          ready = subscribe(filter);
        } finally {
          internals.relaySet = relaySet;
        }
      }
    }
    const sub = await ready;
    if (currentAttempt.get(rpc) !== attempt) return new Promise<NDKSubscription>(() => {});
    for (const relay of down) {
      if (sub.relayFilters?.has(relay.url)) continue;
      sub.relayFilters?.set(relay.url, sub.filters);
      relay.subscribe(sub, sub.filters);
    }
    return sub;
  };
}

/**
 * A bunker:// link has to name a relay (NIP-46): it is where the signer listens. NDK takes a link
 * without one. It then adds the account's own relays to the signer's pool as temporary relays and
 * never connects them, so the subscription never had its EOSE, `connect` was never sent, and the
 * login ran out of time twice and said to check the connection. Such a link, or a session saved
 * from one, is refused at once. A NIP-05 address in place of a link is not: its signer and relays
 * come from the lookup, so neither is known before it. Nor is a signer with no list at all
 * (`relayUrls` undefined): NDK gives that one no pool of its own, and it talks through the main
 * pool, which may well work.
 */
export const NIP46_NO_RELAY_MESSAGE =
  "This bunker link names no relay, so Vega can't reach your signer. Copy the whole link from your signer again.";

export function namesNoRelay(signer: Pick<NDKNip46Signer, "bunkerPubkey" | "relayUrls">): boolean {
  return Boolean(signer.bunkerPubkey) && Array.isArray(signer.relayUrls) && signer.relayUrls.length === 0;
}

function connectOnce(signer: NDKNip46Signer, timeoutMs: number, onApproval?: () => void): Promise<NDKUser> {
  if (namesNoRelay(signer)) return Promise.reject(new Error(NIP46_NO_RELAY_MESSAGE));
  listenPastRelaysThatAreDown(signer);
  const rpc = signer.rpc;
  const attempt = {};
  if (rpc) currentAttempt.set(rpc, attempt);
  let timer: ReturnType<typeof setTimeout>;
  let asked = false;
  let onAuthUrl: () => void = () => {};
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(
        `Remote signer didn't respond within ${Math.round(timeoutMs / 1000)} seconds. Check your connection.`,
      );
      (err as Error & { [TIMED_OUT]?: boolean })[TIMED_OUT] = true;
      reject(err);
    }, timeoutMs);
    // The signer has the request and is asking its user. Sending it again would
    // spend a one-time secret twice: the signer refuses the second, and the
    // login fails while the approval is still on the screen. Once only, so a
    // signer that keeps saying it cannot hold us for good.
    onAuthUrl = () => {
      if (asked) return;
      asked = true;
      clearTimeout(timer);
      timer = setTimeout(
        () => reject(new Error("Your signer asked for approval and none came. Approve Vega there and try again.")),
        NIP46_APPROVAL_TIMEOUT_MS,
      );
      onApproval?.();
    };
    signer.on("authUrl", onAuthUrl);
  });
  return Promise.race([signer.blockUntilReady(), limit]).finally(() => {
    clearTimeout(timer);
    signer.off("authUrl", onAuthUrl);
    if (rpc && currentAttempt.get(rpc) === attempt) currentAttempt.delete(rpc);
  });
}

interface ConnectOptions {
  timeoutMs?: number;
  attempts?: number;
  /** The signer has told us it is asking its user. */
  onApproval?: () => void;
}

/**
 * Connect to a remote signer, re-sending the request once if it goes unanswered.
 *
 * A `connect` request can be missed through nobody's fault: the signer's own
 * subscription to its relay drops and re-subscribes periodically, and anything
 * published into that window is simply never seen. Observed against a
 * self-hosted Bunker46 re-subscribing every 60 seconds — the same login hung
 * once and succeeded moments later with no code change in between. See #51.
 *
 * `blockUntilReady()` ends in a fresh `sendRequest(..., "connect", ...)` on
 * every call, so a second attempt genuinely re-sends rather than waiting on the
 * first. `startListening()` is guarded, but only once its subscription has had
 * its EOSE: an attempt that timed out before then subscribes again (#312, and
 * see `listenPastRelaysThatAreDown`).
 *
 * Only a timeout is retried. An explicit rejection — an expired link, a refused
 * permission — will fail exactly the same way the second time, and retrying it
 * would double the wait before telling the user something they could act on.
 */
export function connectWithTimeout(
  signer: NDKNip46Signer,
  { timeoutMs = NIP46_CONNECT_TIMEOUT_MS, attempts = NIP46_CONNECT_ATTEMPTS, onApproval }: ConnectOptions = {},
): Promise<NDKUser> {
  const attempt = async (n: number): Promise<NDKUser> => {
    try {
      return await connectOnce(signer, timeoutMs, onApproval);
    } catch (err) {
      if (!isTimeout(err) || n >= attempts) throw err;
      debug.warn(`[NIP-46] connect attempt ${n} timed out — re-sending`);
      return attempt(n + 1);
    }
  };
  return attempt(1);
}

/** What a signer shows its user about Vega. No `image`: the signer, or its user's browser, would fetch it from us. */
const CLIENT_METADATA = JSON.stringify({ name: "Vega", url: "https://veganostr.com" });

/**
 * The first login with a bunker:// link: `connectWithTimeout`, with Vega's name in the request.
 *
 * The link says nothing about the client, so without it the signer asks its user to approve
 * "Unknown" (#257). NIP-46 puts it fourth in `connect`, after the secret and the permissions, which
 * are empty when none are asked for. NDK 3.0.3 sends only the first two, so the request is completed
 * on its way out.
 *
 * **Not for a link without a secret.** The second field would have to be empty, and Amber finds a
 * stored app by its secret: an empty one is any app that has none.
 *
 * **Not on a reconnect.** The signer already knows this client, and Amber takes the name from every
 * `connect`, so it would replace one its user had given the connection. The first login does that
 * once there, to the name typed when the link was made; NIP-46 asks for ours here all the same.
 */
export async function loginWithTimeout(signer: NDKNip46Signer, options?: ConnectOptions): Promise<NDKUser> {
  const { rpc } = signer;
  const sendRequest = rpc.sendRequest;
  rpc.sendRequest = (remotePubkey, method, params = [], kind, cb) => {
    const [target, secret, perms = ""] = params;
    const sent = method === "connect" && secret ? [target, secret, perms, CLIENT_METADATA] : params;
    return sendRequest.call(rpc, remotePubkey, method, sent, kind, cb);
  };
  try {
    return await connectWithTimeout(signer, options);
  } finally {
    rpc.sendRequest = sendRequest;
  }
}

/**
 * Connect again to a signer that already knows this client: at startup, and on
 * switching back to its account.
 *
 * The secret of a bunker:// link is good for one connection (NIP-46: the signer
 * should ignore attempts with an old one), and NDK sends it with every
 * `connect`. Signet answers a spent one "Not authorized" and nsec.app does not
 * answer at all, so after one restart the account was read-only until it was
 * added again from a new link. Bunker46 and Amber go by the client's key and
 * take it as before.
 *
 * So the first try is what it always was, and when it fails, refused or
 * unanswered, the second goes without the secret: the signer knows us by our
 * key. Left out for the rest of the session once that worked. It stays in the
 * saved payload and in `acceptSecretEchoAsAck`'s hook, since a signer may still
 * answer with it.
 */
export async function reconnectWithTimeout(
  signer: NDKNip46Signer,
  { timeoutMs = NIP46_CONNECT_TIMEOUT_MS, onApproval }: Omit<ConnectOptions, "attempts"> = {},
): Promise<NDKUser> {
  const secret = signer.secret;
  if (!secret) return connectWithTimeout(signer, { timeoutMs, onApproval });

  let asked = false;
  const noteApproval = () => {
    asked = true;
    onApproval?.();
  };
  try {
    return await connectOnce(signer, timeoutMs, noteApproval);
  } catch (err) {
    // A person was asked and said no, or did not answer: not about the secret,
    // and not to be asked again at once.
    if (asked) throw err;
    debug.warn("[NIP-46] reconnect failed — trying without the link's secret", err);
  }
  signer.secret = undefined;
  try {
    return await connectOnce(signer, timeoutMs, onApproval);
  } catch (err) {
    signer.secret = secret;
    throw err;
  }
}

/**
 * Turn a bunker's connect rejection into something a user can act on.
 *
 * "Unknown client" is the one that matters, because it has at least three
 * entirely innocent causes and the raw message suggests none of them. Measured
 * against Bunker46 on 2026-08-20:
 *
 * - the secret is **single-use** — `consumePendingSecret` deletes it on read,
 *   so pasting the same link a second time (another device, or a fresh install)
 *   always fails
 * - it **expires after 10 minutes**
 * - pending secrets live in an in-memory `Map`, so they **do not survive a
 *   restart of the signer**
 *
 * All three present identically. We hit every one of them in a single afternoon
 * of testing, which is a fair indication of how often users will.
 */
export function explainBunkerConnectError(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "";

  if (/unknown client/i.test(raw)) {
    return "This bunker link is no longer valid. These links are usually single-use and expire after a few minutes, and they stop working if the signer restarts. Generate a fresh bunker:// link in your signer and paste it again.";
  }
  if (raw === NIP46_NO_RELAY_MESSAGE) return raw;
  if (/didn't respond|did not respond|timed out|timeout|asked for approval/i.test(raw)) {
    return raw;
  }
  if (/permission|denied|not allowed|unauthoriz|not authoriz/i.test(raw)) {
    return `Your signer refused the connection: ${raw}`;
  }
  return `Remote signer login failed: ${raw || "the signer rejected the connection"}`;
}

export function pendingClientKeyFor(bunkerUri: string): string | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(NIP46_PENDING_CLIENT_KEY) ?? "null");
    if (saved?.uri !== bunkerUri) return undefined;
    // A malformed key would throw inside NDKPrivateKeySigner and wedge every
    // future attempt at this URI — fall back to a fresh identity instead.
    return HEX_PRIVATE_KEY.test(saved.privateKey) ? saved.privateKey : undefined;
  } catch {
    return undefined;
  }
}

export function rememberPendingClientKey(bunkerUri: string, privateKey: string): void {
  localStorage.setItem(NIP46_PENDING_CLIENT_KEY, JSON.stringify({ uri: bunkerUri, privateKey }));
}

export function forgetPendingClientKey(): void {
  localStorage.removeItem(NIP46_PENDING_CLIENT_KEY);
}

/**
 * NIP-46 lets a bunker answer `connect` with either `"ack"` **or the secret**
 * from the bunker:// URI. NDK only accepts `"ack"` and rejects anything else —
 * and it rejects with `response.error`, which is undefined on a *successful*
 * secret echo, so the failure surfaces as "login failed: undefined" even though
 * the bunker connected us. Normalize the echo to "ack" before NDK sees it.
 *
 * Hooks `rpc.parseEvent`, which decrypts every inbound NIP-46 message and runs
 * before the response is dispatched to the waiting request handler.
 * See https://github.com/hoornet/vega/issues/17.
 *
 * **Every path that produces a signer must call this, not just fresh login.**
 * `toPayload()` persists the bunker:// secret and NDK re-sends it with `connect`
 * on *every* `blockUntilReady()`, so a restored session hits the same echo on
 * each reconnect. Hooking only the login path left restart broken while login
 * looked fine — https://github.com/hoornet/vega/issues/47.
 */
export function acceptSecretEchoAsAck(signer: NDKNip46Signer): void {
  const secret = signer.secret;
  const rpc = signer.rpc;
  if (!secret || typeof rpc?.parseEvent !== "function") return;
  // Restore and switch can both reach the same cached signer; wrapping twice
  // would work but stacks a closure per call for the life of the session.
  if (patchedRpcs.has(rpc)) return;
  patchedRpcs.add(rpc);

  const parseEvent = rpc.parseEvent.bind(rpc);
  rpc.parseEvent = async (event) => {
    const parsed = await parseEvent(event);
    // Requests carry `method`; anything else is a response to something we sent.
    if (!("method" in parsed)) {
      const response = parsed as NDKRpcResponse;
      if (response.result === secret) {
        debug.log("[nip46] bunker acked connect by echoing the secret");
        response.result = "ack";
      }
    }
    return parsed;
  };
}
