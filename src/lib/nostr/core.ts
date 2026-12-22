import NDK, { NDKEvent, NDKFilter, NDKRelay, NDKRelaySet, NDKRelayStatus, NDKSubscription, NDKSubscriptionCacheUsage, calculateRelaySetFromEvent, tryNormalizeRelayUrl } from "@nostr-dev-kit/ndk";
import { debug } from "../debug";
import { clipText } from "../utils";
import { recordFetchOutcome } from "./fetchTotals";
import { settledRelays } from "./settle";
import { useToastStore, goToView } from "../../stores/toast";
import { useRelayListShare } from "../../stores/relayListShare";
import { guardIncomingEvents } from "./authentic";
import { assistantEnabled, isAssistantInvocation } from "../assistant/settings";
import {
  beginAuthAttempt,
  clearPendingAuthRelay,
  describeAuthFailure,
  getOwnDMRelayUrls,
  getPendingAuthRelays,
  getRelayAuthScope,
  looksLikeSignerRefusal,
  looksLikeDisconnect,
  watchRelayAuthFailures,
  pruneOrphanRelaySubscriptions,
  pruneOrphanRelaySubscriptionsInPool,
  recordDeclined,
  recordNoSigner,
  rechallengeRelays,
  shouldAuthenticate,
} from "./relayAuth";

// ─── Fetch timeout helper ───────────────────────────────────────────

/** Race a promise against a timeout. Returns fallback on timeout. */
export function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((resolve) => setTimeout(() => {
      debug.warn(`[Vega] Fetch timed out after ${ms}ms`);
      resolve(fallback);
    }, ms)),
  ]);
}

/**
 * Stop a subscription, then sweep the orphan NDK leaves behind.
 *
 * `sub.stop()` on a RUNNING subscription that never EOSEd returns early without
 * sending CLOSE and without running `cleanup()`, stranding an `authed` listener
 * that later re-REQs with an empty filter set. See the long note on
 * `pruneOrphanRelaySubscriptions`. Prefer this over `sub.stop()` everywhere.
 */
export function stopSubscription(sub: NDKSubscription, instance: NDK): void {
  try { sub.stop(); } catch { /* ignore */ }
  try { pruneOrphanRelaySubscriptionsInPool(instance); } catch { /* ignore */ }
}

export const FEED_TIMEOUT = 8000;    // 8s for feed fetches
export const THREAD_TIMEOUT = 5000;  // 5s per thread round-trip
export const SINGLE_TIMEOUT = 5000;  // 5s for single event lookups

// ─── Active fetch counter + concurrency semaphore ──────────────────
let _activeFetchCount = 0;
/** Number of in-flight fetchWithTimeout calls (subscriptions currently open). */
export function getActiveFetchCount(): number { return _activeFetchCount; }

/**
 * Consecutive fetches that hit their timeout without a single relay answering.
 *
 * `relay.connected` cannot detect a half-open socket. A KVM switch, a suspended
 * laptop or an interface handover takes the network away without the peer ever
 * sending FIN or RST, so the socket stays ESTABLISHED, NDK has no heartbeat to
 * notice (it only measures connect/disconnect *flapping*), and the flag reads
 * `true` forever. Everything downstream that asks "are we connected?" then gets
 * a confident yes while nothing whatsoever is reachable — measured in
 * `connectionLiveness.live.test.ts`: 1 event before the freeze, 0 after, with
 * `relay.connected === true` throughout. Issue #65.
 *
 * A completed fetch is the one signal that cannot be faked: an EOSE means a
 * relay really did answer us. So reachability is inferred from fetch outcomes
 * rather than from socket state.
 *
 * Deliberately *not* an active probe. The previous attempt at this problem
 * (2e03c6c) probed relays and force-disconnected them when the probe timed out,
 * which killed healthy-but-slow relays and death-spiralled against resetNDK.
 * Nothing here disconnects anything; it only reports, and lets the connection
 * monitor in the feed store own recovery.
 */
let _silentFetchStreak = 0;

/**
 * How many consecutive unanswered fetches before the pool is called silent.
 *
 * A relay that is reachable sends EOSE even when it has nothing to give, so one
 * timeout with zero events already means nobody answered. Three in a row — at
 * FEED_TIMEOUT each — is roughly the cost of a single Messages open, which
 * issues exactly three parallel fetches.
 *
 * Not quite true, and worth knowing: one relay of two answering is not NDK's
 * quorum for ending a subscription, so that fetch also times out with zero
 * events and counts here as unanswered. The streak errs towards "silent".
 * That is tolerable for deciding to reconnect and wrong for telling a user a
 * list could not be loaded, so lists use the totals in `fetchTotals.ts`.
 */
const SILENT_FETCH_LIMIT = 3;

/**
 * Timeout for the single fetch that re-tests a pool already judged silent.
 *
 * Short on purpose: it runs on the path a user is actively waiting on — the
 * "Try again" button — and a pool that is genuinely back answers immediately.
 */
const SILENT_RECHECK_TIMEOUT = 3000;

/** In-flight recheck, so concurrent callers share one probe rather than N. */
let _silentRecheck: Promise<boolean> | null = null;

/**
 * True when repeated fetches have gone unanswered, whatever the sockets claim.
 *
 * Read by `ensureConnected` and by the feed store's connection monitor, which
 * owns the escalation ladder (toast → connect → resetNDK).
 */
export function isPoolSilent(): boolean {
  return _silentFetchStreak >= SILENT_FETCH_LIMIT;
}

/** A relay answered us, so the pool is demonstrably reachable. */
function noteRelayAnswered(): void {
  _silentFetchStreak = 0;
}

/** Nobody answered within the timeout. */
function noteFetchUnanswered(): void {
  _silentFetchStreak++;
  if (_silentFetchStreak === SILENT_FETCH_LIMIT) {
    debug.warn(`[Vega] ${SILENT_FETCH_LIMIT} fetches unanswered — treating the pool as silent despite relay.connected`);
  }
}

/**
 * Whether a finished fetch heard from a relay that can speak for the network.
 *
 * The built-in relay cannot. It is on this machine and answers at once with
 * the network gone, so its "I have nothing" says nothing about what the
 * user's relays hold. It counts only when it is all there is: `known` is
 * every relay in the pool, connected or not, the same test `ensureConnected`
 * uses.
 *
 * `known` is deliberately not the set of relays the subscription was sent
 * to. For a filter with authors and no outbox data, NDK sends it to the
 * relays that are connected right now. With the network down that is the
 * built-in relay alone, which then looked like "all that was asked" and was
 * believed: measured with real NDK, a profile's notes came back "answered"
 * in 6 ms with every remote relay unreachable.
 *
 * This is not the silent-pool streak above. That one decides whether to
 * reconnect, and is reset by a subscription-level EOSE or by any event, the
 * built-in relay's included. This one decides whether a list may say
 * "nothing here". Neither is derived from the other.
 */
export function heardFromNetwork(heard: Iterable<string>, known: Iterable<string>): boolean {
  const answered = Array.from(heard);
  if (answered.length === 0) return false;
  const builtIn = builtInRelayTest();
  if (answered.some((url) => !builtIn(url))) return true;
  return !Array.from(known).some((url) => !builtIn(url));
}

/**
 * A test for "this is Vega's built-in relay", good for one decision.
 *
 * The built-in relay is at a local address and is never in the user's list
 * (`connectLocalRelay` puts it in the pool only). A relay at a local address
 * that the user did put in their list is theirs: their own strfry, or the
 * local end of an SSH or Tor tunnel to a relay somewhere else. It is the
 * network as far as they are concerned, and treating it as the built-in one
 * stopped it counting, for answers and for publishing alike.
 *
 * The list is read once per test made, not once per URL.
 */
export function builtInRelayTest(): (url: string) => boolean {
  const own = new Set(getStoredRelayUrls().map(normalizeRelayUrl));
  return (url) => isLocalRelayUrl(url) && !own.has(normalizeRelayUrl(url));
}

/**
 * The relays in the pool that are the user's own, and not Vega's built-in
 * one: those in their list, and those NDK added from their published relay
 * list. Not the ones NDK holds for a while to read other people's notes
 * from, which it keeps on a timer: a note of ours has no business on a relay
 * we only ever read someone else from.
 *
 * A relay in the user's list is theirs whatever the timers say. NDK never
 * takes a relay off its timer list, so one it once borrowed to read someone
 * from still reads as borrowed after the user has added it. Left out, it was
 * not published to, and with no other relay the built-in one's yes was taken
 * for "Posted." (measured with real NDK).
 *
 * `temporaryRelayTimers` is private in NDK's types and present at run time
 * (3.0.3; it is what `permanentAndConnectedRelays` reads). Should it go away,
 * every relay in the pool reads as the user's own, which errs towards trying
 * a relay too many, not towards calling something published that is not.
 */
function ownNetworkRelays(ndk: NDK, builtIn: (url: string) => boolean): NDKRelay[] {
  const temporary = (ndk.pool as unknown as { temporaryRelayTimers?: Map<string, unknown> }).temporaryRelayTimers;
  const listed = new Set(getStoredRelayUrls().map(normalizeRelayUrl));
  return Array.from(ndk.pool.relays.values()).filter(
    (relay) => !builtIn(relay.url) && (listed.has(normalizeRelayUrl(relay.url)) || !temporary?.has(relay.url)),
  );
}

/**
 * `@vega …` asks the assistant; with the assistant on it is never a note.
 * Refused wherever an event is signed or published, before signing, so that a
 * box whose mode switch failed cannot put a question to the assistant on the
 * network under the user's key, nor show it to a remote signer.
 */
export function refuseAssistantInvocation(event: NDKEvent): void {
  if (assistantEnabled() && isAssistantInvocation(event.content ?? "")) {
    throw new Error("it starts with @vega, which asks the assistant instead of posting");
  }
}

/**
 * Publish an event, and call it published only when the network has it.
 *
 * NDK's own `event.publish()` waits until every relay in its set has answered
 * or run out of time, and succeeds if one of them accepted. Its set is worked
 * out per event (the author's write relays, relay hints in the tags, relays
 * of the people tagged) plus every relay of the user's that is connected
 * right now. With the network gone, what is left of that is the built-in
 * relay alone. It accepts, the publish "succeeds", and the app said "Posted."
 * of a note no relay on the network had (shown with real NDK in
 * `publish.live.test.ts`). This is the publish side of `heardFromNetwork`
 * above.
 *
 * So the network goes first, and the built-in relay gets its copy only once
 * a relay on the network has accepted. Not the other way round, and not both
 * at once: an event that the built-in relay holds and nobody else does shows
 * up in the user's own feed as if it had been posted, and a second try makes
 * a second event beside it.
 *
 * When nothing in NDK's set is connected, the user's own relays are tried as
 * well: NDK connects to publish, and gives up after its usual two and a half
 * seconds per relay. Without this, NDK tries one relay of the user's list
 * when the built-in relay is off, and none when it is on.
 *
 * The built-in relay's word does count when it is the only relay the user
 * has: someone who has removed every other relay has chosen to keep their
 * notes here. Relays that are merely down do not make it the network.
 *
 * Throws what NDK throws when no relay took it ("Not enough relays received
 * the event…"), so callers and `explainPublishError` need no second case.
 */
export async function publishToNetwork(event: NDKEvent, relaySet?: NDKRelaySet, timeoutMs?: number): Promise<Set<NDKRelay>> {
  refuseAssistantInvocation(event);
  const ndk = event.ndk ?? getNDK();
  // As NDK does it: signed first, because the relays are worked out from the author.
  if (!event.sig) await event.sign();
  const given = relaySet && relaySet.size > 0 ? relaySet : undefined;
  // A developer's override is the whole answer, as it is in NDK.
  if (!given && ndk.devWriteRelaySet) return event.publish(ndk.devWriteRelaySet, timeoutMs);
  const target = given ?? await calculateRelaySetFromEvent(ndk, event, 1);
  const isBuiltIn = builtInRelayTest();
  const inSet = Array.from(target.relays);
  const builtIn = inSet.filter((relay) => isBuiltIn(relay.url));
  const network = new Set(inSet.filter((relay) => !isBuiltIn(relay.url)));
  if (!Array.from(network).some((relay) => relay.status >= NDKRelayStatus.CONNECTED)) {
    for (const relay of ownNetworkRelays(ndk, isBuiltIn)) network.add(relay);
  }
  // Nothing but the built-in relay exists for this user: its answer is the answer.
  if (network.size === 0) return event.publish(target, timeoutMs);
  const accepted = await event.publish(new NDKRelaySet(network, ndk), timeoutMs);
  // The network has it: now the copy this computer keeps. Best effort, and
  // straight to the relay, so that a failure here is not reported as the
  // event's own.
  for (const relay of builtIn) void relay.publish(event, timeoutMs).catch(() => {});
  return accepted;
}

/** Fresh pool, fresh verdict — used after connect and after a reset. */
function clearSilentFetchStreak(): void {
  _silentFetchStreak = 0;
}

// Hard cap on concurrent NDK subscriptions.
// Without this, rendering 200 cached notes triggers 400+ simultaneous subscriptions
// (useReplyCount + useZapCount per note), each receiving events from 7+ relays → OOM.
const MAX_CONCURRENT_FETCHES = 25;
const _fetchQueue: Array<() => void> = [];

function _runNextFetch() {
  while (_fetchQueue.length > 0 && _activeFetchCount < MAX_CONCURRENT_FETCHES) {
    const next = _fetchQueue.shift()!;
    next();
  }
}

/**
 * Fetch events with explicit subscription lifecycle.
 *
 * IMPORTANT: Do NOT use instance.fetchEvents() here. fetchEvents() creates an
 * NDK subscription internally that we cannot cancel if the timeout fires first.
 * Abandoned subscriptions keep receiving relay data forever, leaking memory.
 *
 * This implementation uses subscribe() directly so we can stop the subscription
 * on both EOSE and timeout. Note that `sub.stop()` alone does NOT guarantee
 * that: on a RUNNING subscription that never EOSEd — which is exactly what a
 * relay answering `CLOSED auth-required:` produces — NDK skips both the CLOSE
 * frame and its listener cleanup. Use `stopSubscription()`, never a bare stop.
 *
 * Concurrency is capped at MAX_CONCURRENT_FETCHES. Excess calls queue and
 * start as slots free up.
 */
export function fetchWithTimeout(
  instance: NDK,
  filter: NDKFilter,
  timeoutMs: number,
  relaySet?: NDKRelaySet,
): Promise<Set<NDKEvent>> {
  return new Promise((resolve) => {
    const start = () => {
      const events = new Set<NDKEvent>();
      // Relays that sent an event. Those that sent EOSE are read off the subscription at the end.
      const heard = new Set<string>();
      let settled = false;
      _activeFetchCount++;

      const finish = (answered: boolean) => {
        if (settled) return;
        settled = true;
        _activeFetchCount--;
        clearTimeout(timer);
        stopSubscription(sub, instance);
        // An EOSE, or any event at all, proves a relay is really talking to us.
        // Only a timeout that collected nothing counts against reachability.
        if (answered || events.size > 0) noteRelayAnswered();
        else noteFetchUnanswered();
        // Separately: did the network answer, for lists that must not call
        // themselves empty on a guess. One relay's EOSE is an answer here even
        // when NDK did not call the whole subscription done.
        for (const relay of sub.eosesSeen ?? []) heard.add(relay.url);
        recordFetchOutcome(heardFromNetwork(heard, instance.pool?.relays?.keys() ?? []));
        resolve(events);
        _runNextFetch();
      };

      const sub = instance.subscribe(
        filter,
        {
          cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY,
          groupable: false,
          closeOnEose: true,
          // Only bites on authors-scoped filters, where NDK resolves each author
          // to their NIP-65 write relays and opens a connection to every one.
          // The default of 2 measured at ~18-21 relays for a single follow list
          // (issue #36) — connections opened and torn down for one fetch. The
          // cost of 1 is redundancy per author, softened by NDK also querying
          // the user's own connected relays regardless of this goal.
          relayGoalPerAuthor: 1,
          // What a fetch returns is what relays hold. NDK also hands an
          // event to every open subscription it matches the moment it is
          // published, before any relay has answered: a reply that no relay
          // then took was in the thread's replies beside "Couldn't publish",
          // and was counted as a relay having answered.
          skipOptimisticPublishEvent: true,
        },
        relaySet,
      );

      sub.on("event", (event: NDKEvent, relay?: NDKRelay) => {
        if (settled) return;
        events.add(event);
        if (relay) heard.add(relay.url);
      });
      // A copy of something another relay sent first is still that relay talking.
      sub.on("event:dup", (_event: unknown, relay?: NDKRelay) => {
        if (!settled && relay) heard.add(relay.url);
      });
      sub.on("eose", () => finish(true));

      const timer = setTimeout(() => {
        debug.warn(`[Vega] Fetch timed out after ${timeoutMs}ms (collected ${events.size} events, queue: ${_fetchQueue.length})`);
        finish(false);
      }, timeoutMs);
    };

    if (_activeFetchCount < MAX_CONCURRENT_FETCHES) {
      start();
    } else {
      _fetchQueue.push(start);
    }
  });
}

/**
 * Ask ONE relay and report whether it finished answering.
 *
 * `fetchWithTimeout` cannot tell you that, and for some questions it is the
 * whole point. A multi-relay subscription ends on NDK's own quorum rule
 * (`NDKSubscription.eoseReceived`): once at least two relays and half of the
 * connected ones have sent EOSE it waits only `1000ms x (1 - fraction)` for the
 * rest — 250ms after three of four — then declares EOSE, and `closeOnEose`
 * stops the subscription. Whatever the slowest relay holds is dropped without a
 * trace. That is fine for a feed and wrong for a single replaceable event that
 * may live on exactly one relay: measured on 2026-10-11, a contact list held
 * only by the slowest of four relays failed to load in 15 of 15 attempts, each
 * returning "nothing" in a steady ~427ms.
 *
 * With a relay set of one there is no quorum to cut short: EOSE means this
 * relay is done, a timeout means it never said. Callers fan this out over the
 * relays they care about and decide what silence means.
 *
 * Deliberately outside the `fetchWithTimeout` queue (a handful of short
 * single-relay subscriptions) and deliberately silent on a timeout: one slow
 * relay is not evidence that the pool is unreachable, so only an answer feeds
 * the liveness signal.
 */
export function fetchFromRelay(
  instance: NDK,
  relay: NDKRelay,
  filter: NDKFilter,
  timeoutMs: number,
): Promise<{ events: NDKEvent[]; answered: boolean }> {
  return new Promise((resolve) => {
    const events: NDKEvent[] = [];
    let settled = false;

    const finish = (answered: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stopSubscription(sub, instance);
      if (answered) noteRelayAnswered();
      resolve({ events, answered });
    };

    const sub = instance.subscribe(
      filter,
      // From this relay, not from this app's own publishing: see `fetchWithTimeout`.
      { cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY, groupable: false, closeOnEose: true, skipOptimisticPublishEvent: true },
      new NDKRelaySet(new Set([relay]), instance),
    );
    sub.on("event", (event: NDKEvent) => {
      if (!settled) events.push(event);
    });
    sub.on("eose", () => finish(true));

    const timer = setTimeout(() => finish(false), timeoutMs);
  });
}

export const RELAY_STORAGE_KEY = "wrystr_relays";

export const FALLBACK_RELAYS = [
  "wss://relay.veganostr.com",
  "wss://relay.damus.io",
  "wss://nos.lol",
  "wss://relay.snort.social",
];

// Override NDK's default outbox relays (purplepag.es can have DNS issues)
export const OUTBOX_RELAYS = [
  "wss://relay.veganostr.com/",
  "wss://relay.damus.io/",
  "wss://nos.lol/",
  "wss://relay.nostr.band/",
];

/** Normalize relay URL: lowercase host, strip trailing slash, deduplicate. */
export function normalizeRelayUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

/**
 * The embedded relay (Vega's own, in src-tauri/src/relay), which lives in the pool but deliberately never in
 * the stored relay list.
 *
 * Tolerates either URL form — callers pass `NDKRelay.url` (trailing slash) as
 * often as stored URLs (stripped), and the port is assigned at runtime by the
 * Rust side, so it cannot be matched as a constant.
 */
export function isLocalRelayUrl(url: string): boolean {
  return /^ws:\/\/(127\.0\.0\.1|localhost):/.test(normalizeRelayUrl(url));
}

/** The user's own relays, on this computer's list or on their published one, that are not among `asked`: they are down. */
export function relaysDown(instance: NDK, asked: { url: string }[]): string[] {
  // As the pool writes them: a host in capitals, or the slash the defaults end in, is no other relay.
  const same = (url: string) => { try { return normalizeRelayUrl(new URL(url).href); } catch { return url; } };
  const up = new Set(asked.map((relay) => same(relay.url)));
  const own = [...getStoredRelayUrls(), ...ownNetworkRelays(instance, builtInRelayTest()).map((relay) => relay.url)];
  return [...new Set(own.map(same))].filter((url) => !up.has(url));
}

/** Vega's public relay: strfry on relay.veganostr.com. */
export const VEGA_RELAY = "wss://relay.veganostr.com";
/**
 * The Go relay that was the default from v0.12.x to v0.16.1. Since 2026-10-21 the
 * name is an alias of VEGA_RELAY on the server, for good: one relay, two names. A
 * list that held both names held one relay twice, two sockets and a duplicate in
 * the shared relay list, so the one-time step below gives the old name the new
 * one where it stands. Exported for the tests.
 */
export const RETIRED_VEGA_RELAY = "wss://relay2.veganostr.com";
// v0.12.x: the Vega relay added to lists saved before it existed.
const VEGA_RELAY_MIGRATED_KEY = "wrystr_vega_relay_added";
// October 2026: the retired name replaced by the strfry relay's in lists that hold it.
// v0.16.2 had a step in between (`wrystr_vega_relay_strfry_added`) that put the strfry
// relay in front of the retired one and kept both, while the Go relay was still the only
// relay holding some of what Vega users had published; this step covers a list that never
// saw it, and the flag it set is not read any more.
const RETIRED_RELAY_RENAMED_KEY = "wrystr_vega_relay2_dropped";
/** Whether the list holds this address: an exact comparison of normalized addresses, not a substring test. */
const holdsRelay = (list: string[], url: string): boolean => list.some((u) => u === url);

export function getStoredRelayUrls(): string[] {
  try {
    const stored = localStorage.getItem(RELAY_STORAGE_KEY);
    if (stored) {
      // Deduplicate on load (handles legacy duplicates from trailing-slash mismatch)
      const urls: string[] = JSON.parse(stored);
      const seen = new Set<string>();
      let list = urls.map(normalizeRelayUrl).filter((u) => {
        if (seen.has(u)) return false;
        seen.add(u);
        return true;
      });

      // One-time: inject Vega relay for existing users
      if (!localStorage.getItem(VEGA_RELAY_MIGRATED_KEY)) {
        localStorage.setItem(VEGA_RELAY_MIGRATED_KEY, "1");
        if (!holdsRelay(list, VEGA_RELAY)) {
          list.unshift(VEGA_RELAY);
          saveRelayUrls(list);
        }
      }

      // One-time: the retired name is the strfry relay (see RETIRED_VEGA_RELAY), so it takes
      // the new name where it stands, and a list that holds both names keeps the one that
      // comes first. A list the user took the Vega relay out of is left alone. The list has
      // changed, so it is marked as not shared yet: the published relay list still names the
      // old one, and NDK connects to every relay in it until the list is shared anew.
      if (!localStorage.getItem(RETIRED_RELAY_RENAMED_KEY)) {
        localStorage.setItem(RETIRED_RELAY_RENAMED_KEY, "1");
        if (holdsRelay(list, RETIRED_VEGA_RELAY)) {
          const named = new Set<string>();
          list = list
            .map((u) => (u === RETIRED_VEGA_RELAY ? VEGA_RELAY : u))
            .filter((u) => {
              if (named.has(u)) return false;
              named.add(u);
              return true;
            });
          saveRelayUrls(list);
          // The marker is a courtesy: a store that cannot write must not turn a list
          // that was just saved into the defaults (the catch below returns those).
          try { useRelayListShare.getState().mark(true); } catch { /* ignore */ }
        }
      }

      return list;
    }
    // A fresh install starts from the defaults, which already hold the Vega relay, so there is
    // nothing to inject later. Without the flags, the first list ever saved (the user's first
    // Remove) was read back as an existing user's and the relay put back at once, under a toast
    // that said "Removed".
    localStorage.setItem(VEGA_RELAY_MIGRATED_KEY, "1");
    localStorage.setItem(RETIRED_RELAY_RENAMED_KEY, "1");
  } catch { /* ignore */ }
  return FALLBACK_RELAYS;
}

export function saveRelayUrls(urls: string[]) {
  localStorage.setItem(RELAY_STORAGE_KEY, JSON.stringify(urls.map(normalizeRelayUrl)));
  _allowedRelays = null;
}

/**
 * "Use authors' relays (NIP-65 outbox)".
 *
 * **On by default**, and deliberately so. Outbox was silently enabled for the
 * entire history of the app — the code believed omitting `outboxRelayUrls`
 * disabled it, and it never did (see the outbox section in CLAUDE.md). So every
 * release users are happy with shipped *with* this behaviour: switching it off
 * would be the untested change, not the safe one. Users who want Vega confined
 * to their own relay list turn it off; everyone else keeps the reach they have.
 * See issue #35.
 */
const OUTBOX_ENABLED_KEY = "wrystr_use_author_relays";

export function isOutboxRelaysEnabled(): boolean {
  return localStorage.getItem(OUTBOX_ENABLED_KEY) !== "false";
}

export function setOutboxRelaysEnabled(enabled: boolean): void {
  localStorage.setItem(OUTBOX_ENABLED_KEY, enabled ? "true" : "false");
}

/** Cached so the connection filter doesn't re-parse localStorage per relay per author. */
let _allowedRelays: Set<string> | null = null;

/**
 * Gate for every relay NDK wants to connect to.
 *
 * NDK calls this in two places that matter: `NDKPool.addRelay`, and — crucially —
 * the OutboxTracker, where it prunes the read/write relays discovered from each
 * author's NIP-65 list. That second one is what stops a follow feed from
 * expanding into every relay your follows happen to write to (29, in the report
 * on issue #35) while your own list holds exactly one.
 */
export function isRelayAllowed(url: string): boolean {
  if (isOutboxRelaysEnabled()) return true;
  const normalized = normalizeRelayUrl(url);
  // The embedded strfry relay is deliberately never in the stored list.
  if (isLocalRelayUrl(normalized)) return true;
  return allowedRelaySet().has(normalized);
}

/** The stored relay list as a normalized Set, memoized. Invalidated by saveRelayUrls. */
function allowedRelaySet(): Set<string> {
  if (!_allowedRelays) {
    _allowedRelays = new Set(getStoredRelayUrls().map(normalizeRelayUrl));
  }
  return _allowedRelays;
}

/**
 * "My relays" as the AUTH scope sees them: the configured list plus the user's
 * own *published* NIP-17 DM relays (kind 10050). The DM relays belong here
 * because a dedicated DM inbox relay is precisely the relay that gates kind
 * 1059 behind NIP-42 and precisely the relay a privacy-minded user keeps out
 * of their general list — without this, issue #49's target user gets their DM
 * relay reached and then refused. See the registry in relayAuth.ts for why a
 * recipient's DM relays get no such treatment.
 */
function authScopeRelaySet(): Set<string> {
  const dmRelays = getOwnDMRelayUrls();
  if (dmRelays.length === 0) return allowedRelaySet();
  return new Set([...allowedRelaySet(), ...dmRelays.map(normalizeRelayUrl)]);
}

/**
 * Answer a relay's NIP-42 AUTH challenge — or decline it.
 *
 * Returns `true`/`false` and never a signed event, which is not a style choice.
 * On `true` NDK builds and signs the kind 22242 itself with `ndk.signer` read
 * at signing time, sets the relay to AUTHENTICATED, and retries publishes that
 * were blocked awaiting auth. The `NDKEvent` branch does none of those, and
 * `NDKRelayAuthPolicies.signIn` — the obvious thing to reach for — caches
 * `signer ??= ndk?.signer` into a closure it never clears, so after an account
 * switch it would authenticate as the *previous* identity. We do not use it.
 *
 * One stable module-level function, so the scope is read per challenge. That is
 * what makes the setting live without a reconnect, and it sidesteps the fact
 * that reassigning `ndk.relayAuthDefaultPolicy` would not reach relays created
 * by `getUserRelayList` or `NDKRelaySet.fromRelayUrls`, which capture the value
 * into `relay.authPolicy` at construction.
 *
 * MUST only ever be installed as `ndk.relayAuthDefaultPolicy`, never assigned
 * to `relay.authPolicy`: NIP-46's RPC pool sets its own policy per relay using
 * the ephemeral client key, and overwriting that would authenticate to bunker
 * relays as the user's main identity.
 *
 * Worth noting the asymmetry with `relayConnectionFilter`: `fromRelayUrls`
 * bypasses that filter but *does* propagate this policy, so a temporary relay
 * that slipped past Relay reach still gets scope-checked here.
 */
export async function relayAuthPolicy(relay: NDKRelay): Promise<boolean> {
  const instance = getNDK();

  // Declining is the right answer with no signer, not deferral. Returning true
  // parks `ndk.once("signer:ready", authenticate)` holding a challenge that
  // will have expired by the time it fires — and it fires as whatever identity
  // logs in next, which is not necessarily the one the challenge was issued to.
  // We re-challenge explicitly on signer:ready instead.
  if (!instance.signer) {
    recordNoSigner(relay.url);
    debug.log(`[Vega] AUTH challenge from ${relay.url} declined: not signed in yet`);
    return false;
  }

  const scope = getRelayAuthScope();
  if (!shouldAuthenticate(relay.url, scope, authScopeRelaySet(), isLocalRelayUrl(relay.url))) {
    recordDeclined(relay.url);
    debug.log(`[Vega] AUTH challenge from ${relay.url} declined: not in your relay list`);
    return false;
  }

  // One signature per handshake. NDK re-challenges while the first signature is
  // still in flight, and every extra challenge is another round-trip to the
  // user's signer — three per relay against a real bunker, each one an approval
  // request they have to look at. See beginAuthAttempt for why declining here
  // cannot wedge the relay.
  if (!beginAuthAttempt(relay)) {
    debug.log(`[Vega] AUTH to ${relay.url} already in flight — not signing again`);
    return false;
  }

  // Last hook before the ghosts discharge: tseep emits synchronously, so NDK's
  // premature `emit("authed")` lands the instant this resolves.
  pruneOrphanRelaySubscriptions(relay);

  clearPendingAuthRelay(relay.url);
  debug.log(`[Vega] Authenticating to ${relay.url}`);
  return true;
}

/**
 * The stored relay list in NDK's own normalized form (trailing slash).
 *
 * NDK's temporary-relay pruner is an **exact string match**:
 *
 *     if (this.ndk.explicitRelayUrls?.includes(relay.url)) return;
 *     this.removeRelay(relay.url);
 *
 * `relay.url` always carries a trailing slash, because `NDKRelay` normalizes it.
 * But NDK's *constructor* assigns `opts.explicitRelayUrls` verbatim — only the
 * setter normalizes — so handing it our stripped form made every relay configured
 * at startup read to the pruner as disposable. Relays added later survived, since
 * `syncExplicitRelayUrl` pushes `tryNormalizeRelayUrl`. Normalizing at this one
 * boundary makes both paths agree.
 *
 * Storage keeps the stripped form (`saveRelayUrls`); only the handoff to NDK
 * converts. Don't "fix" this by assigning `ndk.explicitRelayUrls` — that setter
 * clears the pool. See `syncExplicitRelayUrl`.
 */
function ndkExplicitRelayUrls(): string[] {
  return getStoredRelayUrls().map((u) => tryNormalizeRelayUrl(u) ?? u);
}

/**
 * Shared NDK options. Both NIP-65 knobs MUST be passed explicitly — each one
 * defaults to on, and each was silently on for the app's entire history.
 *
 * - `enableOutboxModel`: NDK treats anything other than a literal `false` as
 *   enabled (`if (!(opts.enableOutboxModel === false))`), so simply omitting
 *   `outboxRelayUrls` — which is what this code used to do — left the outbox
 *   model fully switched on.
 * - `autoConnectUserRelays`: on login, `setActiveUser` → `getUserRelayList`
 *   reads the signed-in user's *published* kind-10002 list and adds every relay
 *   in it with a plain `pool.addRelay()` — **no prune timer, so they stay for
 *   the life of the instance**. That is a third way relays enter the pool, and
 *   it is why the pool settles above the configured count (issue #36).
 *
 * Both are tied to the same "Relay reach" switch, because to a user they are
 * one promise: reach beyond my list, or don't. `relayConnectionFilter` already
 * blocks the second path when reach is off — this makes the intent explicit
 * rather than relying on the filter to catch it.
 */
function ndkOptions() {
  return {
    explicitRelayUrls: ndkExplicitRelayUrls(),
    enableOutboxModel: isOutboxRelaysEnabled(),
    autoConnectUserRelays: isOutboxRelaysEnabled(),
    relayConnectionFilter: isRelayAllowed,
    // Scope is read per challenge inside the policy, so this needs no reset
    // when the setting changes — see relayAuthPolicy.
    relayAuthDefaultPolicy: relayAuthPolicy,
  };
}

let ndk: NDK | null = null;
let ndkCreatedAt: number | null = null;

export function getNDK(): NDK {
  if (!ndk) {
    // Outbox discovery connects to every event author's preferred relays, ballooning
    // the relay pool from 7 to 40+ and flooding startLiveFeed() with a firehose of
    // events from all those relays simultaneously → OOM crash. Disabling it takes an
    // explicit `enableOutboxModel: false`; see ndkOptions().
    ndk = guardIncomingEvents(new NDK(ndkOptions()));
    ndkCreatedAt = Date.now();
    attachAuthListeners(ndk);
  }
  return ndk;
}

/**
 * Re-challenge relays that asked who we were before we could answer.
 *
 * The policy declines when there is no signer yet — deferring instead would
 * park NDK's `signer:ready` handler on a challenge that has since expired, and
 * fire it as whichever identity logged in next. Bouncing the connection asks
 * the relay for a fresh challenge, which is the only way to get one.
 */
function attachAuthListeners(instance: NDK): void {
  instance.on("signer:ready", () => {
    const { noSigner } = getPendingAuthRelays();
    if (noSigner.length > 0) rechallengeRelays(instance, noSigner);
  });

  // A failed AUTH is otherwise completely silent: NDK swallows it into an event
  // nobody listens to, the relay simply never authenticates, and the user gets
  // an empty Messages view with no way to learn why. The most likely cause is
  // also the most fixable one — a remote signer that has not been granted
  // permission to sign kind 22242. Bunker46's default permission set covers
  // kinds 0, 1, 3, 4 and 7 and nothing else, so this is the *default* outcome
  // for a fresh bunker connection, not an edge case.
  watchRelayAuthFailures(instance, announceAuthFailure);
}

/**
 * Say that a relay did not accept Vega's sign-in: once per relay per session,
 * in words about what it costs the user, with a way to the Relays view.
 * Exported for its test.
 */
export function announceAuthFailure(relay: { url: string }, err: unknown): void {
  if (_authFailureNotified.has(relay.url)) return;
  const detail = describeAuthFailure(err);
  // The connection went, not the relay's answer: nothing to tell, and the
  // relay keeps its one notice for a refusal that may still come.
  if (looksLikeDisconnect(detail)) return;
  _authFailureNotified.add(relay.url);

  const host = relayHost(relay.url);
  debug.warn(`[Vega] AUTH to ${relay.url} failed:`, err);

  // Lead with what it means for the user. The relay's own words follow,
  // attributed and trimmed: they are useless to most people and exactly
  // what a bug report needs, and the debug logger is silent in release
  // builds, so this toast is the only place they can be read.
  const said = clipText(detail.replace(/^error:\s*/i, ""), 90);
  const message = looksLikeSignerRefusal(detail)
    ? `Your signer refused to sign you in to ${host}${said ? ` (${said})` : ""}. Remote signers often need permission to sign in to relays (kind 22242). Check it for a pending approval.`
    : `${host} didn't accept Vega's sign-in, so private messages stored only there may be missing.${said ? ` The relay said: "${said}".` : ""}`;

  // The Relays view is where this can be acted on: it lists the relay and
  // holds the "Relay authentication" switch. A long message, so it stays long.
  useToastStore.getState().addToast(message, "warning", {
    autoCloseMs: 12000,
    action: { label: "Relays", run: goToView("relays") },
  });
}

/** One notice per relay per session — a reconnect loop must not become a toast loop. */
const _authFailureNotified = new Set<string>();

function relayHost(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

export function getNDKUptimeMs(): number | null {
  return ndkCreatedAt ? Date.now() - ndkCreatedAt : null;
}

/**
 * Destroy the current NDK instance and create a fresh one.
 * Preserves the signer (login state) but resets all relay connections.
 * Use as a last resort when relay connections are unrecoverable.
 */
export async function resetNDK(): Promise<void> {
  const oldInstance = ndk;
  const oldSigner = oldInstance?.signer ?? null;

  // Only preserve the stored relay URLs — do NOT preserve outbox-discovered relays.
  // Outbox-discovered relays are the source of the relay pool explosion (7 → 40+).
  const storedUrls = ndkExplicitRelayUrls();

  // Disconnect all relays on old instance
  if (oldInstance?.pool?.relays) {
    for (const relay of oldInstance.pool.relays.values()) {
      try { relay.disconnect(); } catch { /* ignore */ }
    }
  }

  // Create fresh instance with only the stored relay URLs
  ndk = guardIncomingEvents(new NDK({ ...ndkOptions(), explicitRelayUrls: storedUrls }));
  ndkCreatedAt = Date.now();
  attachAuthListeners(ndk);

  // Restore signer so user stays logged in
  if (oldSigner) {
    ndk.signer = oldSigner;
  }

  // Connect fresh. The streak belongs to the pool that earned it; carrying it
  // across a reset would leave the new instance born silent.
  clearSilentFetchStreak();
  debug.log("[Vega] NDK instance reset — connecting fresh relays");
  // Bounded: NDK's `connect()` resolves only once every relay in the list
  // has connected, so with one relay down it never does, and the Relay reach
  // switch stayed busy for the rest of the session.
  await connectAndSettle(ndk, 4000);
  await waitForConnectedRelay(ndk, 5000);

  // Re-add local relay if enabled (dynamic import to avoid circular dependency)
  import("../localRelay").then(({ isLocalRelayEnabled, connectLocalRelay }) => {
    if (isLocalRelayEnabled()) {
      connectLocalRelay().catch(() => {});
    }
  }).catch(() => {});

  const relays = Array.from(ndk.pool?.relays?.values() ?? []);
  const connected = relays.filter((r) => r.connected).length;
  debug.log(`[Vega] Fresh connection: ${connected}/${relays.length} relays connected`);
}

/**
 * Add/remove a URL in NDK's own `explicitRelayUrls` array.
 *
 * Removing a relay from `pool.relays` is NOT enough to stop using it. NDK falls
 * back to `explicitRelayUrls` whenever it builds a relay set for a filter it
 * can't scope to specific authors (`calculateRelaySetsFromFilter`), and re-adds
 * those URLs to the pool — so a deleted relay comes back on the very next
 * subscription and only stays gone after a restart, when the fresh NDK instance
 * is constructed from the stored list. That was issue #35.
 *
 * The array is mutated in place on purpose. Assigning `instance.explicitRelayUrls`
 * runs a setter that also does `pool.relayUrls = urls`, which CLEARS the pool and
 * rebuilds every NDKRelay from scratch — that would drop the embedded local relay,
 * which is deliberately in the pool but never in the stored relay list
 * (see `localRelay.ts`).
 */
function syncExplicitRelayUrl(instance: NDK, url: string, present: boolean): void {
  const list = instance.explicitRelayUrls;
  if (!Array.isArray(list)) return;

  // NDK stores its own normalized form (trailing slash); ours is stripped.
  const ndkUrl = tryNormalizeRelayUrl(url);
  const variants = new Set([url, normalizeRelayUrl(url), ...(ndkUrl ? [ndkUrl] : [])]);

  for (let i = list.length - 1; i >= 0; i--) {
    if (variants.has(list[i])) list.splice(i, 1);
  }
  if (present) list.push(ndkUrl ?? url);
}

export function addRelay(url: string): void {
  const normalized = normalizeRelayUrl(url);
  const instance = getNDK();
  const urls = getStoredRelayUrls();
  if (!urls.includes(normalized)) {
    saveRelayUrls([...urls, normalized]);
  }
  // Without this the relay lives in the pool but is invisible to NDK's relay-set
  // calculation, so nothing actually subscribes to it until the next restart.
  syncExplicitRelayUrl(instance, normalized, true);
  // Check both with and without trailing slash since NDK may use either
  if (!instance.pool?.relays.has(normalized) && !instance.pool?.relays.has(normalized + "/")) {
    const relay = new NDKRelay(normalized, undefined, instance);
    instance.pool?.addRelay(relay, true);
  }
}

export function removeRelay(url: string): void {
  const instance = getNDK();
  // NDK may store URLs with or without trailing slash — check both
  const variants = [url, url.replace(/\/$/, ""), url.replace(/\/?$/, "/")];
  for (const v of variants) {
    const relay = instance.pool?.relays.get(v);
    if (relay) {
      relay.disconnect();
      instance.pool?.relays.delete(v);
    }
  }
  syncExplicitRelayUrl(instance, url, false);
  // Compared normalised: the pool's URL carries a trailing slash and the stored
  // one does not, and a row drawn from the pool passed the pool's form, so the
  // relay left the pool and stayed in the list, back at the next check.
  const gone = normalizeRelayUrl(url);
  saveRelayUrls(getStoredRelayUrls().filter((u) => normalizeRelayUrl(u) !== gone));
}

function waitForConnectedRelay(instance: NDK, timeoutMs: number): Promise<void> {
  return new Promise((resolve, _reject) => {
    const timer = setTimeout(() => {
      // Even on timeout, continue — some relays may connect later
      debug.warn("Relay connection timeout, continuing anyway");
      resolve();
    }, timeoutMs);

    const check = () => {
      const relays = Array.from(instance.pool?.relays?.values() ?? []);
      const hasConnected = relays.some((r) => r.connected);
      if (hasConnected) {
        clearTimeout(timer);
        resolve();
      } else {
        setTimeout(check, 300);
      }
    };
    check();
  });
}

/**
 * The relays worth asking right now: every connected one, after giving the pool
 * a moment to finish connecting.
 *
 * Login asks for the contact list before the first socket is open, so "whoever
 * is connected this instant" would be nobody. This waits until at least one
 * remote relay is up, then a short settle period for the rest, so a relay that
 * is merely a little slower to connect is still asked. A relay that never
 * connects is left out: it cannot answer, and counting its silence would mean
 * one dead relay in someone's list stops them ever following anyone.
 *
 * The rest get as long again as the first one took, and never less than
 * `settleMs`: over Tor the first takes seconds, and so do the others.
 *
 * Pass `getNDK` itself, not what it returns, for a wait that a reset may cross
 * (the Relay reach switch, "Try again"): `resetNDK` disconnects the old pool's
 * relays and makes a new one, so a wait on the old instance ends with nobody up.
 */
export function relaysToAsk(instance: NDK | (() => NDK), maxWaitMs = 5000, settleMs = 1200): Promise<NDKRelay[]> {
  const current = typeof instance === "function" ? instance : () => instance;
  return settledRelays(
    () => Array.from(current().pool?.relays?.values() ?? []),
    (relay) => !isLocalRelayUrl(relay.url),
    maxWaitMs,
    settleMs,
  );
}

/**
 * Connect, and go on as soon as there is something to ask: every relay up, or
 * the first one and a moment for the others, or the limit. NDK's `connect()`
 * alone resolves only once every relay in the list is up, so one that is down
 * held everything for the whole limit: fifteen seconds for Global, four for
 * Following, with the other relays there after a tenth of a second.
 */
async function connectAndSettle(instance: NDK, maxWaitMs: number): Promise<void> {
  await Promise.race([instance.connect(), relaysToAsk(instance, maxWaitMs)]);
}

export async function connectToRelays(): Promise<void> {
  await connectAndSettle(getNDK(), 15_000);
}

/**
 * Ensure at least one relay is connected.
 * If relays report connected, trust them and return immediately.
 * Only reconnect if zero relays are connected — never force-disconnect working connections.
 */
export async function ensureConnected(): Promise<boolean> {
  const instance = getNDK();
  const relays = Array.from(instance.pool?.relays?.values() ?? []);
  // The embedded strfry relay is on ws://127.0.0.1 and stays connected through
  // any network failure, so it can never speak for remote reachability. Letting
  // it into this count made `some(connected)` permanently true for everyone who
  // enabled it, which silently disarms every recovery path below. Fall back to
  // the full list when it is the only relay there is, so a local-only setup
  // isn't declared offline forever. Issue #65.
  const remotes = relays.filter((r) => !isLocalRelayUrl(r.url));
  const candidates = remotes.length > 0 ? remotes : relays;
  const connectedCount = candidates.filter((r) => r.connected).length;

  if (connectedCount > 0 && !isPoolSilent()) {
    return true; // Trust relay.connected — don't probe or disconnect
  }

  if (connectedCount > 0) {
    // Sockets claim to be up while nothing answers: half-open. `connect()`
    // cannot help, because NDK skips relays it believes are already connected,
    // and disconnecting on suspicion is exactly what death-spiralled in
    // 2e03c6c.
    //
    // Verify rather than assert. Nothing else on this path can clear the
    // streak: every caller that would issue a fetch is gated behind *this*
    // function, so reporting `false` and stopping would make the DM view's
    // "Try again" a button that can never succeed and leave the notification
    // poller permanently convinced. One cheap fetch is the way back — and it
    // feeds the same signal, so an answered recheck clears the streak as a
    // side effect and the next caller gets a plain `true`.
    debug.warn("[Vega] Relays report connected but nothing is answering — re-testing");
    _silentRecheck ??= fetchWithTimeout(instance, { kinds: [1], limit: 1 }, SILENT_RECHECK_TIMEOUT)
      .then(() => !isPoolSilent())
      .finally(() => { _silentRecheck = null; });
    const recovered = await _silentRecheck;
    debug.log(`[Vega] Silent-pool recheck: ${recovered ? "relays answering again" : "still unreachable"}`);
    return recovered;
  }

  debug.warn(`[Vega] No relays connected (${relays.length} in pool) — attempting reconnect`);

  try {
    await connectAndSettle(instance, 4000);
    await waitForConnectedRelay(instance, 3000);
    const after = Array.from(instance.pool?.relays?.values() ?? []);
    const nowConnected = after.some((r) => r.connected);
    debug.log(`[Vega] Reconnect ${nowConnected ? "succeeded" : "failed"}`);
    return nowConnected;
  } catch {
    debug.error("[Vega] Reconnect failed");
    return false;
  }
}
