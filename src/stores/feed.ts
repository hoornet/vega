import { create } from "zustand";
import { NDKEvent, NDKFilter, NDKKind, NDKSubscription, NDKSubscriptionCacheUsage } from "@nostr-dev-kit/ndk";
import { connectToRelays, relaysToAsk, builtInRelayTest, ensureConnected, resetNDK, fetchGlobalFeed, fetchBatchEngagement, fetchTrendingCandidates, getNDK, isLocalRelayUrl, isPoolSilent, stopSubscription } from "../lib/nostr";
import { seedReactionsCache } from "../hooks/useReactions";
import { useToastStore } from "./toast";
import { useWoTStore } from "./wot";
import { dbLoadFeed, dbSaveNotes } from "../lib/db";
import { diagWrapFetch, logDiag, startRelaySnapshots, startDiagFileFlusher, getRelayStates } from "../lib/feedDiagnostics";
import { debug } from "../lib/debug";
import { fetchMark, wentUnanswered, type LoadOutcome } from "../lib/listLoad";
// Local relay imports deferred to avoid circular dependency
// import { isLocalRelayEnabled, connectLocalRelay } from "../lib/localRelay";

const TRENDING_CACHE_KEY = "wrystr_trending_cache";
const TRENDING_TTL = 10 * 60 * 1000; // 10 minutes
// Virtualization bounds the DOM-node / decoded-bitmap count; this cap just
// bounds the in-memory `notes` array as hygiene (not a hard memory limit).
const MAX_FEED_SIZE = 1000;

// Live subscription handle — persists across store calls
let liveSub: NDKSubscription | null = null;

// Batch incoming live events — flush to state every 250ms instead of per-event.
// Without this, 8 relays × N events/s each trigger individual Zustand updates
// → individual React re-renders → cascading profile/image fetches → OOM.
let liveBatch: NDKEvent[] = [];
let liveBatchTimer: ReturnType<typeof setTimeout> | null = null;

export function isLiveSubActive(): boolean {
  return liveSub !== null;
}
// Guards against React StrictMode double-invoke and concurrent calls
let connectCalled = false;
let checkInterval: ReturnType<typeof setInterval> | null = null;
/** The keys of the connection toasts, so that "Back online" can take the others down. */
export const CONNECTION_LOST = "connection:lost";
export const CONNECTION_RESET = "connection:reset";

interface FeedState {
  notes: NDKEvent[];
  pendingNotes: NDKEvent[];
  loading: boolean;
  loadingOlder: boolean;
  feedReachedEnd: boolean;
  connected: boolean;
  /**
   * How the last load of each tab ended. "unreachable" means nothing came back
   * and no relay answered, so an empty tab is not known to be empty.
   */
  outcome: { global: LoadOutcome; trending: LoadOutcome };
  focusedNoteIndex: number;
  lastUpdated: Record<string, number>;
  trendingNotes: NDKEvent[];
  trendingLoading: boolean;
  connect: () => Promise<void>;
  loadCachedFeed: () => Promise<void>;
  loadFeed: () => Promise<void>;
  loadOlderNotes: () => Promise<void>;
  startLiveFeed: () => void;
  flushPendingNotes: () => void;
  loadTrendingFeed: (force?: boolean) => Promise<void>;
  setFocusedNoteIndex: (n: number) => void;
}


/**
 * Checks relay connectivity every 5 s and reconnects when nothing answers.
 * Always reads `getNDK()` fresh: the instance may be replaced by `resetNDK()`.
 * Exported for its test.
 */
export function startConnectionMonitor(set: (patch: Partial<FeedState>) => void, get: () => FeedState): void {
  let offlineStreak = 0;

  const checkConnection = () => {
    const currentNdk = getNDK();
    const relays = Array.from(currentNdk.pool?.relays?.values() ?? []);
    // Two things this must not believe. The embedded relay lives on
    // ws://127.0.0.1 and survives any network failure, so it cannot answer
    // for remote reachability — with it in the pool this predicate was
    // permanently true and the whole ladder below was dead code. And
    // `relay.connected` stays true on a half-open socket, so a fetch that
    // nobody answers is the more honest signal. Both are issue #65.
    const remotes = relays.filter((r) => !isLocalRelayUrl(r.url));
    const candidates = remotes.length > 0 ? remotes : relays;
    const hasConnected = candidates.some((r) => r.connected) && !isPoolSilent();

    if (hasConnected) {
      // Also after a reset, which zeroes the streak: "Connection lost" was
      // said, and would otherwise stay up with nothing to take it down.
      if (offlineStreak > 0 || !get().connected) {
        // "Connection lost" and "Resetting" are no longer true: down they come.
        const toasts = useToastStore.getState();
        toasts.removeByKey(CONNECTION_LOST);
        toasts.removeByKey(CONNECTION_RESET);
        toasts.addToast("Back online", "success");
      }
      offlineStreak = 0;
      if (!get().connected) set({ connected: true });
    } else {
      offlineStreak++;

      // Mark offline once, on the check that crosses the 15s grace.
      //
      // This used to be guarded by `get().connected`, which the very next
      // statement falsified — so from the second tick onwards the whole
      // block was skipped and neither the retry nor the reset below could
      // ever run. The nuclear reset has never fired. That went unnoticed
      // while relays closed cleanly, because NDK reconnects those by
      // itself; a half-open socket has no such self-healing, which is the
      // #65 case this ladder now has to carry.
      if (offlineStreak === 3) {
        set({ connected: false });
        logDiag({ ts: new Date().toISOString(), action: "connection_lost", details: `No relays connected after ${offlineStreak} checks` });
        useToastStore.getState().addToast("Connection lost \u2014 reconnecting\u2026", "warning", { key: CONNECTION_LOST, sticky: true });
      }

      if (offlineStreak >= 3) {
        // Nuclear reset after 6 consecutive failures (30s)
        if (offlineStreak >= 6) {
          offlineStreak = 0;
          useToastStore.getState().addToast("Resetting relay connections\u2026", "info", { key: CONNECTION_RESET });
          resetNDK().then(() => {
            if (getNDK().pool?.relays) {
              const after = Array.from(getNDK().pool.relays.values());
              if (after.some((r) => r.connected)) {
                set({ connected: true });
                const toasts = useToastStore.getState();
                toasts.removeByKey(CONNECTION_LOST);
                toasts.removeByKey(CONNECTION_RESET);
                toasts.addToast("Relays reconnected", "success");
                // Restart live sub after NDK reset
                get().startLiveFeed();
              }
            }
          }).catch(() => {});
        } else {
          currentNdk.connect().catch(() => {});
        }
      }
    }
  };

  // Store interval handle so it's never duplicated (guard above prevents this,
  // but be defensive in case resetNDK restarts things)
  if (checkInterval) clearInterval(checkInterval);
  checkInterval = setInterval(checkConnection, 5000);
}

export const useFeedStore = create<FeedState>((set, get) => ({
  notes: [],
  pendingNotes: [],
  loading: false,
  loadingOlder: false,
  feedReachedEnd: false,
  connected: false,
  outcome: { global: "pending", trending: "pending" },
  focusedNoteIndex: -1,
  lastUpdated: {},
  trendingNotes: [],
  trendingLoading: false,
  setFocusedNoteIndex: (n: number) => set({ focusedNoteIndex: n }),
  flushPendingNotes: () => {
    const { pendingNotes, notes } = get();
    if (pendingNotes.length === 0) return;
    const existingIds = new Set(notes.map((n) => n.id));
    const newEvents = pendingNotes.filter((e) => !existingIds.has(e.id));
    const merged = [...newEvents, ...notes]
      .sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0))
      .slice(0, MAX_FEED_SIZE);
    set({ notes: merged, pendingNotes: [], lastUpdated: { ...get().lastUpdated, global: Date.now() } });
  },

  connect: async () => {
    // Guard: React StrictMode double-invokes effects — only connect once.
    if (connectCalled) return;
    connectCalled = true;

    try {
      const connectStart = performance.now();
      // Goes on once the first relay is up and the others have had a moment;
      // the fifteen seconds are for when none comes up.
      await Promise.race([
        connectToRelays(),
        new Promise<void>((resolve) => setTimeout(resolve, 15000)),
      ]);
      set({ connected: true });

      // Connect local embedded relay if enabled, then sync recent events
      try {
        const { isLocalRelayEnabled, connectLocalRelay, syncToLocalRelay } = await import("../lib/localRelay");
        if (isLocalRelayEnabled()) {
          await connectLocalRelay();
          const { useUserStore } = await import("./user");
          // The catch-up waits for the whole list. It marks everything up to
          // now as synced, whoever it asked: what only a slower relay holds
          // would never be fetched again. With nobody there to ask it does not
          // run, and the next start fetches what this one could not. `getNDK`
          // itself: a reset during the wait replaces the instance, and the old
          // one's relays are down by the end of it. That the new pool gets the
          // built-in relay back only later does not matter: the catch-up writes
          // to it directly, not through the pool.
          relaysToAsk(getNDK, 15_000, 15_000).then((up) => {
            const isBuiltIn = builtInRelayTest();
            if (up.every((relay) => isBuiltIn(relay.url))) return;
            const { pubkey, follows } = useUserStore.getState();
            if (pubkey) return syncToLocalRelay(pubkey, follows);
          }).catch((err) =>
            debug.warn("[Vega] Local relay sync failed:", err),
          );
        }
      } catch (err) {
        debug.warn("[Vega] Local relay setup failed:", err);
      }

      const connectMs = Math.round(performance.now() - connectStart);
      logDiag({
        ts: new Date().toISOString(),
        action: "relay_connect",
        durationMs: connectMs,
        relayStates: getRelayStates(),
        details: `Initial connection complete`,
      });
      startRelaySnapshots();
      startDiagFileFlusher(); // opt-in; no-op unless the user turned the log on

      startConnectionMonitor(set, get);
    } catch (err) {
      connectCalled = false; // allow retry on error
      logDiag({ ts: new Date().toISOString(), action: "connect_failed", details: String(err) });
    }
  },

  loadCachedFeed: async () => {
    try {
      const rawNotes = await dbLoadFeed(MAX_FEED_SIZE);
      if (rawNotes.length === 0) return;
      const ndk = getNDK();
      const events = rawNotes.map((raw) => new NDKEvent(ndk, JSON.parse(raw)));
      set({ notes: events });
    } catch {
      // Cache read failure is non-critical
    }
  },

  /**
   * One-shot feed fetch — loads initial batch, then starts live subscription.
   */
  loadFeed: async () => {
    if (get().loading) return;
    set({ loading: true, feedReachedEnd: false });
    try {
      await ensureConnected();
      const mark = fetchMark();
      const fresh = await diagWrapFetch("global_fetch", () => fetchGlobalFeed(100));
      if (fresh.length === 0 && wentUnanswered(mark)) {
        // Nobody answered. Nothing to merge, and the notes on screen were not
        // "updated just now": the time in the header stays where it was.
        set({ loading: false, outcome: { ...get().outcome, global: "unreachable" } });
        return;
      }

      // Merge with currently displayed notes
      const freshIds = new Set(fresh.map((n) => n.id));
      const kept = get().notes.filter((n) => !freshIds.has(n.id));
      const merged = [...fresh, ...kept]
        .sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0))
        .slice(0, MAX_FEED_SIZE);

      set({ notes: merged, loading: false, focusedNoteIndex: -1, lastUpdated: { ...get().lastUpdated, global: Date.now() }, outcome: { ...get().outcome, global: "answered" } });

      // Persist fresh notes to SQLite (fire-and-forget)
      dbSaveNotes(fresh.map((e) => JSON.stringify(e.rawEvent())));

      // Live subscription disabled: NDK accumulates all incoming firehose events
      // internally regardless of our pendingNotes cap, causing unbounded memory growth.
      // Feed is manual-refresh only until NDK subscription memory is resolved.
      // get().startLiveFeed();
    } catch {
      // The fetch wrapper has already logged it. The feed says so in plain
      // words: this used to put "Feed failed: Error: …" above the notes.
      set({ loading: false, outcome: { ...get().outcome, global: "error" } });
    }
  },

  /**
   * Load a page of older notes for infinite scroll. Fetches notes created
   * before the oldest one currently loaded, dedups, merges, caps at
   * MAX_FEED_SIZE. Self-guards against concurrent calls and end-of-feed.
   */
  loadOlderNotes: async () => {
    const { notes, loadingOlder, feedReachedEnd } = get();
    if (loadingOlder || feedReachedEnd || notes.length === 0) return;
    if (notes.length >= MAX_FEED_SIZE) {
      set({ feedReachedEnd: true });
      return;
    }
    set({ loadingOlder: true });
    try {
      const oldestOf = (list: NDKEvent[]) =>
        list[list.length - 1]?.created_at ?? Math.floor(Date.now() / 1000);

      const older = await diagWrapFetch("global_older", () => fetchGlobalFeed(50, oldestOf(notes)));
      // Re-read notes after the await — a refresh may have run concurrently.
      let current = get().notes;
      const unseen = (candidates: NDKEvent[], have: NDKEvent[]) => {
        const ids = new Set(have.map((n) => n.id));
        return candidates.filter((e) => !ids.has(e.id));
      };
      let newOlder = unseen(older, current);

      if (newOlder.length === 0) {
        // One empty answer is not evidence that the history has ended. A slow
        // relay, a momentary drop, or a limit/until interaction that returns
        // only events we already hold all produce it — and treating it as
        // final switched infinite scroll off for the rest of the session, with
        // only a manual Refresh to bring it back. Retry once, matching what
        // trending, followers, profile notes and hashtag feeds already do.
        // See #63.
        await new Promise((r) => setTimeout(r, 3000));

        // The user may have refreshed or switched away while we waited.
        if (get().feedReachedEnd) { set({ loadingOlder: false }); return; }

        current = get().notes;
        const retried = await diagWrapFetch("global_older_retry", () =>
          fetchGlobalFeed(50, oldestOf(current)),
        );
        current = get().notes;
        newOlder = unseen(retried, current);

        if (newOlder.length === 0) {
          // Two empty answers in a row, three seconds apart. Now believe it.
          set({ loadingOlder: false, feedReachedEnd: true });
          return;
        }
      }
      const merged = [...current, ...newOlder]
        .sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0))
        .slice(0, MAX_FEED_SIZE);
      set({ notes: merged, loadingOlder: false });
    } catch (err) {
      debug.warn("[Vega] Failed to load older notes:", err);
      set({ loadingOlder: false });
    }
  },

  /**
   * Start a persistent live subscription for new notes.
   * New events stream in and are prepended to the feed in real time.
   */
  startLiveFeed: () => {
    // Close the existing subscription, if any. Never a bare stop(): a subscription that has
    // never EOSEd leaves its "authed" listener behind, and an auth-required relay then gets a
    // REQ with no filters (see "Orphan relay subscriptions" in CLAUDE.md).
    if (liveSub) {
      stopSubscription(liveSub, getNDK());
      liveSub = null;
    }

    const ndk = getNDK();
    const since = Math.floor(Date.now() / 1000);
    const filter: NDKFilter = { kinds: [NDKKind.Text], since, limit: 20 };

    const sub = ndk.subscribe(filter, {
      closeOnEose: false,  // Keep subscription open — this is the key difference
      groupable: false,
      cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY,
      // NDK hands an event to every matching subscription the moment it is
      // published, before any relay has answered. A note no relay then took
      // appeared under "1 new note" beside "Couldn't publish". From a relay
      // or not at all.
      skipOptimisticPublishEvent: true,
    });

    sub.on("event", (event: NDKEvent) => {
      // Accumulate incoming events into pendingNotes — do NOT render them
      // immediately. Rendering new notes triggers profile image loads which
      // accumulate in WebKit's decoded image cache without eviction, causing
      // unbounded memory growth. The user clicks "N new notes" to flush.
      liveBatch.push(event);

      if (!liveBatchTimer) {
        liveBatchTimer = setTimeout(() => {
          liveBatchTimer = null;
          const batch = liveBatch;
          liveBatch = [];

          const current = get().notes;
          const pending = get().pendingNotes;
          const existingIds = new Set([...current, ...pending].map((n) => n.id));
          const newEvents = batch.filter((e) => !existingIds.has(e.id));
          if (newEvents.length === 0) return;

          // Cap pending at 100 to avoid unbounded accumulation
          const updatedPending = [...newEvents, ...pending].slice(0, 100);
          set({ pendingNotes: updatedPending });
        }, 250);
      }
    });

    sub.on("eose", () => {
      logDiag({
        ts: new Date().toISOString(),
        action: "live_feed_eose",
        details: "Live subscription received EOSE — now streaming new events",
      });
    });

    liveSub = sub;
    debug.log("[Vega] Live feed subscription started");
  },

  loadTrendingFeed: async (force?: boolean) => {
    if (get().trendingLoading) return;

    // Check cache first (skip if forced refresh)
    if (!force) {
      try {
        const cached = localStorage.getItem(TRENDING_CACHE_KEY);
        if (cached) {
          const { timestamp } = JSON.parse(cached) as { noteIds: string[]; timestamp: number };
          if (Date.now() - timestamp < TRENDING_TTL && get().trendingNotes.length > 0) {
            return; // Cache still valid and notes already in store
          }
        }
      } catch { /* ignore cache errors */ }
    }

    // A refresh used to empty the list before asking. When nobody answered,
    // the notes that had been on screen were gone and the tab said there were
    // none. They now stay until there is something to put in their place.
    set({ trendingLoading: true });
    const mark = fetchMark();
    try {
      let notes = await fetchTrendingCandidates(200, 24);

      // Retry once after 3s if relays returned nothing (common on slow startup)
      if (notes.length === 0) {
        await new Promise((r) => setTimeout(r, 3000));
        notes = await fetchTrendingCandidates(200, 24);
      }

      if (notes.length === 0) {
        const unanswered = wentUnanswered(mark);
        set({
          trendingLoading: false,
          outcome: { ...get().outcome, trending: unanswered ? "unreachable" : "answered" },
          // A relay that answered "nothing" on a refresh is the new truth.
          ...(force && !unanswered ? { trendingNotes: [] } : {}),
        });
        return;
      }
      set({ outcome: { ...get().outcome, trending: "answered" } });

      const eventIds = notes.map((n) => n.id).filter(Boolean) as string[];
      const wotState = useWoTStore.getState();
      const wotActive = wotState.enabled && wotState.wotSet.size > 0;
      const engagement = await fetchBatchEngagement(eventIds, undefined, wotActive ? wotState.wotSet : undefined);

      // Seed per-note reaction cache so emoji pills render instantly
      for (const [id, eng] of engagement) {
        if (eng.reactionGroups.size > 0) {
          seedReactionsCache(id, eng.reactionGroups, eng.myReactions, wotActive);
        }
      }

      const now = Math.floor(Date.now() / 1000);
      const scored = notes
        .map((note) => {
          const eng = engagement.get(note.id) ?? { reactions: 0, replies: 0, zapSats: 0 };
          const ageHours = (now - (note.created_at ?? now)) / 3600;
          const decay = 1 / (1 + ageHours * 0.15);
          const engScore = eng.reactions * 1 + eng.replies * 3 + eng.zapSats * 0.01;
          // Base recency score ensures notes appear even when engagement data times out
          const score = (engScore + 0.1) * decay;
          return { note, score };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, 50)
        .map((s) => s.note);

      set({ trendingNotes: scored, trendingLoading: false, lastUpdated: { ...get().lastUpdated, trending: Date.now() } });

      // Cache note IDs + timestamp
      localStorage.setItem(TRENDING_CACHE_KEY, JSON.stringify({
        noteIds: scored.map((n) => n.id),
        timestamp: Date.now(),
      }));
    } catch {
      // Not the shared `error`: that banner is only shown on Global, where
      // "Trending failed" then appeared over a feed that had loaded fine.
      set({ trendingLoading: false, outcome: { ...get().outcome, trending: "error" } });
    }
  },
}));
