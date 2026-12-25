import { useEffect, useState, useCallback, useRef } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useFeedStore } from "../../stores/feed";
import { useUserStore } from "../../stores/user";
import { useMuteStore } from "../../stores/mute";
import { useUIStore, hasChosenFeedTab } from "../../stores/ui";
import { useWoTStore } from "../../stores/wot";
import { fetchFollowFeed, getNDK, ensureConnected } from "../../lib/nostr";
import { diagWrapFetch, logDiag } from "../../lib/feedDiagnostics";
import { matchesScriptFilter, FILTER_SCRIPTS } from "../../lib/language";
import { rowHeight } from "../../lib/rowHeight";
import { estimateNoteHeight } from "../../lib/feedEstimate";
import { NoteCard } from "./NoteCard";
import { ArticleCard } from "../article/ArticleCard";
import { ComposeBox } from "./ComposeBox";
import { AssistantSourceProvider, toPackNote } from "../assistant/source";
import { StartHereCard } from "./StartHereCard";
import { PeopleToStartWith } from "../shared/PeopleToStartWith";
import { FOLLOWS_TO_START } from "../../stores/firstRun";
import { storedInterests } from "../../lib/interests";
import { looksLikePayload } from "../../lib/noteFilters";
import { SkeletonNoteList } from "../shared/Skeleton";
import { RelayStatusBadge } from "./RelayStatusBadge";
import { NDKEvent } from "@nostr-dev-kit/ndk";
import { ViewHeader } from "../shared/ViewHeader";
import { Tabs, tabPanelProps } from "../shared/Tabs";
import { Button } from "../shared/Button";
import { RefreshCw } from "lucide-react";
import { ListState, stateWithoutRows, followListState, didNotLoad } from "../shared/ListState";
import { loadList, type LoadOutcome } from "../../lib/listLoad";
import { InHomeFeed } from "../../hooks/useUnsentText";

function timeAgo(ts: number): string {
  const sec = Math.floor((Date.now() - ts) / 1000);
  if (sec < 5) return "just now";
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  return `${hr}h ago`;
}

export function Feed() {
  const notes = useFeedStore((s) => s.notes);
  const pendingNotes = useFeedStore((s) => s.pendingNotes);
  const flushPendingNotes = useFeedStore((s) => s.flushPendingNotes);
  const loading = useFeedStore((s) => s.loading);
  const storeOutcome = useFeedStore((s) => s.outcome);
  const connect = useFeedStore((s) => s.connect);
  const loadCachedFeed = useFeedStore((s) => s.loadCachedFeed);
  const loadFeed = useFeedStore((s) => s.loadFeed);
  const loadOlderNotes = useFeedStore((s) => s.loadOlderNotes);
  const loadingOlder = useFeedStore((s) => s.loadingOlder);
  const trendingNotes = useFeedStore((s) => s.trendingNotes);
  const trendingLoading = useFeedStore((s) => s.trendingLoading);
  const loadTrendingFeed = useFeedStore((s) => s.loadTrendingFeed);
  const focusedNoteIndex = useFeedStore((s) => s.focusedNoteIndex);
  const lastUpdated = useFeedStore((s) => s.lastUpdated);
  const loggedIn = useUserStore((s) => s.loggedIn);
  const ownPubkey = useUserStore((s) => s.pubkey);
  const follows = useUserStore((s) => s.follows);
  const followsStatus = useUserStore((s) => s.followsStatus);
  const fetchFollows = useUserStore((s) => s.fetchFollows);
  const mutedPubkeys = useMuteStore((s) => s.mutedPubkeys);
  const contentMatchesMutedKeyword = useMuteStore((s) => s.contentMatchesMutedKeyword);
  const storedTab = useUIStore((s) => s.feedTab);
  const setTab = useUIStore((s) => s.setFeedTab);
  const openHashtag = useUIStore((s) => s.openHashtag);
  const feedLanguageFilter = useUIStore((s) => s.feedLanguageFilter);
  const setFeedLanguageFilter = useUIStore((s) => s.setFeedLanguageFilter);
  const wotEnabled = useWoTStore((s) => s.enabled);
  const wotSet = useWoTStore((s) => s.wotSet);
  const wotLoading = useWoTStore((s) => s.loading);
  const buildWoT = useWoTStore((s) => s.buildWoT);
  const myPubkey = useUserStore((s) => s.pubkey);
  // "Following" does not exist without an account; a remembered choice of it
  // must not leave a signed-out feed on a tab that is not shown.
  const tab = storedTab === "following" && !loggedIn ? "trending" : storedTab;
  const [followNotes, setFollowNotes] = useState<NDKEvent[]>([]);
  const [followLoading, setFollowLoading] = useState(false);
  const [followOutcome, setFollowOutcome] = useState<LoadOutcome>("pending");
  // Only the newest Following load may land. The follow list changes while
  // one is in flight (each adopted contact list starts another), and so can
  // the account.
  const followLoadSeq = useRef(0);
  const [, setTick] = useState(0);

  // Tick every 10s to keep "last updated" relative time fresh
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 10000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    // Show cached notes immediately, then fetch fresh ones once connected
    loadCachedFeed();
    connect().then(() => loadFeed());
  }, []);


  // The feed is never unmounted, so these notes outlive an account switch.
  // Since a load nobody answers now keeps what is on screen, they would be
  // the previous account's notes, kept "from before" under the new one.
  useEffect(() => {
    followLoadSeq.current++;
    setFollowNotes([]);
    setFollowOutcome("pending");
    setFollowLoading(false);
  }, [myPubkey]);
  // Keep this effect above the one that starts a load. Effects run in order,
  // and the other way round this one would cancel the load just started.

  useEffect(() => {
    if (tab === "following" && loggedIn && follows.length > 0) {
      loadFollowFeed();
    }
    if (tab === "trending") {
      loadTrendingFeed();
    }
  }, [tab, follows]);

  // The feed opens on Following by default. For an account that follows nobody
  // that is an empty page, so send it to Trending instead, once, and only if
  // the user has not picked a tab themselves. "Follows nobody" is trusted only
  // when the list actually loaded.
  useEffect(() => {
    if (tab === "following" && followsStatus === "loaded" && follows.length === 0 && !hasChosenFeedTab()) {
      setTab("trending", { remember: false });
    }
  }, [tab, followsStatus, follows.length]);

  useEffect(() => {
    if (wotEnabled && myPubkey && follows.length > 0 && wotSet.size === 0 && !wotLoading) {
      buildWoT(myPubkey, follows);
    }
  }, [wotEnabled, myPubkey, follows]);

  const loadFollowFeed = useCallback(async () => {
    const seq = ++followLoadSeq.current;
    setFollowLoading(true);
    const result = await loadList(async () => {
      await ensureConnected();
      return diagWrapFetch("follow_fetch", () => fetchFollowFeed(follows));
    });
    if (seq !== followLoadSeq.current) return;
    if (result.status === "loaded") {
      setFollowNotes(result.items.slice(0, 100));
      const prev = useFeedStore.getState().lastUpdated;
      useFeedStore.setState({ lastUpdated: { ...prev, following: Date.now() } });
      setFollowOutcome("answered");
    } else {
      // Nobody answered, or the load failed. The notes already on screen stay:
      // an empty result used to replace them, and a feed that had loaded went
      // blank. A failure used to end as "No notes to show" and an unhandled rejection.
      setFollowOutcome(result.status);
    }
    setFollowLoading(false);
  }, [follows]);

  const isFollowing = tab === "following";
  const isTrending = tab === "trending";
  const activeNotes = isTrending ? trendingNotes : isFollowing ? followNotes : notes;
  const isLoading = isTrending ? trendingLoading : isFollowing ? followLoading : loading;
  const tabOutcome: LoadOutcome = isTrending ? storeOutcome.trending : isFollowing ? followOutcome : storeOutcome.global;
  // Following shows nothing without a follow list, and why it has none matters.
  const needsFollows = isFollowing && follows.length === 0;
  // "People to start with" stays above the notes until the account follows
  // three, and for the whole visit once shown: the first Follow used to empty
  // the tab's empty state, and with it the list, and the tab became that one
  // person's notes. The list sits in the scroll container, above the virtual
  // rows, which are offset by its measured height (`scrollMargin`).
  const [startList, setStartList] = useState(false);
  useEffect(() => { setStartList(false); }, [ownPubkey]);
  useEffect(() => {
    if (isFollowing && followsStatus === "loaded" && follows.length < FOLLOWS_TO_START) setStartList(true);
  }, [isFollowing, followsStatus, follows.length]);
  const showStartList = isFollowing && startList && follows.length > 0;
  const startListRef = useRef<HTMLDivElement>(null);
  const [startListHeight, setStartListHeight] = useState(0);
  useEffect(() => {
    const el = startListRef.current;
    if (!el) { setStartListHeight(0); return; }
    setStartListHeight(el.offsetHeight);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setStartListHeight(el.offsetHeight));
    observer.observe(el);
    return () => observer.disconnect();
  }, [showStartList]);
  // Read only when it will be shown. A stored value that does not parse used to throw during render.
  const interests = needsFollows && followsStatus === "loaded" ? storedInterests(ownPubkey) : [];
  const reloadTab = () => {
    if (isTrending) void loadTrendingFeed(true);
    else if (isFollowing) void loadFollowFeed();
    else void loadFeed();
  };

  /** Whether this tab's filters let a note through. */
  const shows = (event: NDKEvent) => {
    if (mutedPubkeys.includes(event.pubkey)) return false;
    if (contentMatchesMutedKeyword(event.content)) return false;
    if (wotEnabled && wotSet.size > 0 && !wotSet.has(event.pubkey)) return false;
    if (looksLikePayload(event.content, { strangers: !isFollowing })) return false;
    if (!matchesScriptFilter(event.tags, event.content.trim(), feedLanguageFilter)) return false;
    return true;
  };
  const filteredNotes = activeNotes.filter(shows);

  // Virtualized feed list: only ~25 note cards stay mounted in the DOM at any
  // time regardless of feed length. This is the structural fix for the WebKit
  // bitmap-accumulation OOM — fewer <img> elements alive = bounded memory.
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: filteredNotes.length,
    getScrollElement: () => scrollRef.current,
    scrollMargin: startListHeight,
    // Content-aware estimate: a flat estimate makes every row snap to its real
    // height on first measurement → upward-scroll flicker. estimateNoteHeight
    // predicts the height from the note's content so the snap is negligible.
    estimateSize: (index) => {
      const e = filteredNotes[index];
      if (!e) return 140;
      // The content column is 42rem (672px) at most, less the scrollbar: the
      // column's side padding is worked out from the pane's full width, and the
      // scrollbar then comes out of what is left. Card padding (32) and the
      // avatar column (48) come off that.
      const el = scrollRef.current;
      // The feed stays mounted while another view is shown, and a hidden
      // element reports a width of 0. The list still asks for estimates then
      // (a refetch changes the count), and an estimate for a column of minus
      // 80px would be kept. Give a flat answer and let the real one be
      // computed once the feed is on screen.
      if (!el || el.clientWidth === 0) return 140;
      const column = Math.min(el.clientWidth, 672 - (el.offsetWidth - el.clientWidth));
      return estimateNoteHeight(e, column - 80);
    },
    overscan: 6,
    // Key measurements by note id, not list index. The feed list mutates order
    // constantly — new notes prepend (flushPendingNotes), the WoT filter removes
    // mid-list items, tab switches swap the whole array. With the default
    // index-based key, a cached row height would be reapplied to whatever note
    // now sits at that index → cards overlap or leave gaps. Stable id keys pin
    // each measurement to its own note.
    getItemKey: (index) => filteredNotes[index]?.id ?? index,
    // The default measureElement (real getBoundingClientRect + ResizeObserver),
    // except while the feed is hidden: see rowHeight.
    // A previous custom measureElement reused cached sizes on backward scroll
    // to dodge upward-scroll flicker (TanStack/virtual#659) — but for rows not
    // yet measured (e.g. notes revealed by toggling the WoT filter) the
    // "cache" was just the 140px estimate, so tall image notes rendered far
    // bigger than their recorded size and overlapped their neighbours. Media
    // now sits in fixed-aspect boxes, so row heights are stable and the
    // flicker workaround is no longer needed.
    measureElement: (row, entry, list) => rowHeight(scrollRef.current, row, entry, list),
  });

  // Keyboard nav (j/k) moves focusedNoteIndex; virtualization unmounts off-screen
  // rows, so bring the focused row into the rendered window when it changes.
  useEffect(() => {
    if (focusedNoteIndex >= 0) virtualizer.scrollToIndex(focusedNoteIndex, { align: "center" });
  }, [focusedNoteIndex, virtualizer]);

  const virtualItems = virtualizer.getVirtualItems();

  // Tab switches start at the top.
  //
  // One scroll container serves all three tabs, so without this the offset
  // carries over — and the same offset means wildly different things per tab
  // (the bottom of Global is weeks of history, the bottom of Trending is
  // hours). See #62.
  //
  // Restoring the previous reading position was tried and abandoned. Anchoring
  // to a note id rather than a pixel offset handles the list mutating, but not
  // the real problem: row heights are measured, then change when images finish
  // loading, and `scrollToIndex` derives its offset from the sum of preceding
  // heights. The target moves while you are travelling to it, so you land near
  // the note rather than on it — confirmed in the running app, consistently
  // short of the mark.
  //
  // Holding the anchor steady would take a scroll-anchoring loop correcting the
  // offset as heights settle. That is real machinery in the exact measurement
  // path that has already shipped overlapping cards, gaps and upward-scroll
  // flicker. Not worth a fourth for a convenience.
  const prevTab = useRef(tab);
  useEffect(() => {
    if (prevTab.current === tab) return;
    prevTab.current = tab;
    scrollRef.current?.scrollTo({ top: 0 });
  }, [tab]);

  // Infinite scroll (Global tab only): when the user nears the bottom of the
  // virtualized list, load the next page of older notes. loadOlderNotes
  // self-guards against concurrent calls and end-of-feed.
  useEffect(() => {
    if (tab !== "global") return;
    const last = virtualItems[virtualItems.length - 1];
    if (last && last.index >= filteredNotes.length - 8) {
      loadOlderNotes();
    }
  }, [virtualItems, filteredNotes.length, tab, loadOlderNotes]);

  return (
    <InHomeFeed.Provider value={true}>
    <div className="h-full flex flex-col">
      {/* Header */}
      <ViewHeader
        hiddenTitle="Home"
        // Order follows the default: the people you chose first, the open
        // firehose last. Following is only offered to someone signed in.
        tabs={
          <Tabs
            label="Feed"
            panel="feed-panel"
            tabs={[
              ...(loggedIn ? [{ id: "following" as const, label: "Following" }] : []),
              { id: "trending" as const, label: "Trending" },
              { id: "global" as const, label: "Global" },
            ]}
            value={tab}
            onChange={setTab}
          />
        }
        actions={
          <>
          <select
            value={feedLanguageFilter ?? ""}
            onChange={(e) => setFeedLanguageFilter(e.target.value || null)}
            className="bg-transparent text-text-dim text-ui border border-border-strong px-1.5 py-0.5 focus:outline-none hover:border-text-dim transition-colors cursor-pointer rounded-lg"
          >
            <option value="">All scripts</option>
            {FILTER_SCRIPTS.map((s) => (
              <option key={s} value={s}>{s.toLowerCase()}</option>
            ))}
          </select>
          <RelayStatusBadge />
          {/* Always there, at a fixed width. It used to appear when a tab's
              first load finished, which could push the header onto two lines
              and move the tabs just as someone reached for them. The same
              goes for the Refresh button's width below. */}
          <span className="text-text-dim text-caption w-16 text-right tabular-nums">
            {lastUpdated[tab] ? timeAgo(lastUpdated[tab]) : ""}
          </span>
          <Button
            onClick={() => {
              logDiag({ ts: new Date().toISOString(), action: "refresh_click", details: `tab=${tab}` });
              reloadTab();
            }}
            busy={isLoading}
          >
            {/* The label stays and the icon gives way to a spinner of its size, so the button keeps its width. */}
            <RefreshCw />Refresh
          </Button>
          </>
        }
      />

      {/* Compose */}
      {loggedIn && !!getNDK().signer && (
        // `@vega` in the box asks about the notes on screen now (the rows the list has drawn).
        <AssistantSourceProvider source={() => {
          const drawn = virtualItems.map((vi) => filteredNotes[vi.index]).filter(Boolean);
          return { kind: "feed", notes: (drawn.length > 0 ? drawn : filteredNotes).slice(0, 30).map(toPackNote) };
        }}>
        <ComposeBox
          onPublished={isFollowing ? undefined : loadFeed}
          onNoteInjected={isFollowing ? (event) => setFollowNotes((prev) => [event, ...prev]) : undefined}
          // Trending is ranked and will not show a new note. On the other tabs
          // the note goes to the top of the list, unless this tab's own
          // filters hide it: a note that starts with "[", a muted word, the
          // script filter. Then too the box emptied and nothing else changed.
          confirmPosted={(event) => isTrending || !shows(event)}
        />
        </AssistantSourceProvider>
      )}

      {/* What to do first, for an account made here. Above the list, on every tab. */}
      <StartHereCard />

      {/* Error + new-notes banners — pinned above the scroll area so they never
          offset the virtualizer's coordinate space (its spacer must start at scrollTop 0) */}
      {/* A refresh that fails or goes unanswered leaves the tab as it was
          and says so here: whenever the tab holds notes, shown or filtered
          out. With none held, the list itself says it. */}
      {!isLoading && didNotLoad(tabOutcome) && activeNotes.length > 0 && (
        <div role="status" className="border-b border-border-subtle bg-bg-raised shrink-0">
          {/* In the notes' column, so it reads as being about them. */}
          <p className="content-column-block px-4 py-2 text-text-muted text-ui">
            {tabOutcome === "unreachable"
              ? "Couldn't reach your relays, so this may be out of date."
              : "Couldn't refresh, so this may be out of date."}
          </p>
        </div>
      )}

      {tab === "global" && pendingNotes.length > 0 && (
        <button
          onClick={flushPendingNotes}
          className="w-full py-2 text-ui text-accent border-b border-accent/20 bg-accent/5 hover:bg-accent/10 transition-colors shrink-0"
        >
          {pendingNotes.length} new {pendingNotes.length === 1 ? "note" : "notes"} — click to load
        </button>
      )}

      {/* Feed (virtualized scroll container) */}
      <div ref={scrollRef} {...tabPanelProps("feed-panel", tab)} className="flex-1 overflow-y-auto content-column">
        {/* A tab with no rows says which of four things is true: still loading,
            really empty, relays did not answer, or the load failed. */}
        {filteredNotes.length === 0 && (needsFollows ? (
          <ListState
            state={followListState(followsStatus)}
            loadingLabel="Loading the people you follow…"
            empty="You're not following anyone yet."
            emptyHint="Follow a few people and their notes will show up here."
            emptyAction={(
              <div className="w-full">
                {interests.length > 0 && (
                  <div className="mb-4">
                    <p className="text-text-dim text-caption mb-2">Explore your interests:</p>
                    <div className="flex flex-wrap justify-center gap-1.5">
                      {interests.map((tag) => (
                        <button
                          key={tag}
                          onClick={() => openHashtag(tag)}
                          className="px-2.5 py-1 text-ui border border-border text-text-muted hover:border-accent/40 hover:text-accent transition-colors rounded-sm"
                        >
                          #{tag}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                <PeopleToStartWith />
              </div>
            )}
            what="the list of people you follow"
            onRetry={() => void fetchFollows()}
          />
        ) : (
          <ListState
            state={stateWithoutRows(isLoading, activeNotes.length, tabOutcome)}
            loadingLabel="Loading notes…"
            loading={<SkeletonNoteList count={6} />}
            empty={isTrending
              ? "No trending notes right now."
              : feedLanguageFilter && activeNotes.length > 0
                ? `No ${feedLanguageFilter} notes found.`
                : "No notes to show."}
            emptyHint={isTrending
              ? "Check back in a bit."
              : feedLanguageFilter && activeNotes.length > 0
                ? "Try clearing the script filter, or refresh."
                : "Try refreshing, or another tab."}
            what={isTrending ? "trending notes" : isFollowing ? "notes from the people you follow" : "the feed"}
            onRetry={reloadTab}
          />
        ))}

        {showStartList && filteredNotes.length > 0 && (
          <div ref={startListRef} className="border-b border-border-subtle">
            <PeopleToStartWith />
          </div>
        )}

        {/* Virtualized list — only the visible window of cards stays in the DOM */}
        {filteredNotes.length > 0 && (
          <div style={{ height: `${virtualizer.getTotalSize()}px`, position: "relative", width: "100%" }}>
            {virtualItems.map((vi) => {
              const event = filteredNotes[vi.index];
              return (
                <div
                  key={event.id}
                  data-index={vi.index}
                  ref={virtualizer.measureElement}
                  // A row is its own stacking context (the transform), and later
                  // rows paint over earlier ones, so a menu that opens downward
                  // would be covered by the next note. Lift the row that has one open.
                  className="has-[[data-popover-open]]:z-10"
                  style={{ position: "absolute", top: 0, left: 0, width: "100%", transform: `translateY(${vi.start - startListHeight}px)` }}
                >
                  {event.kind === 30023 ? (
                    <ArticleCard event={event} />
                  ) : (
                    <NoteCard event={event} focused={focusedNoteIndex === vi.index} />
                  )}
                </div>
              );
            })}
          </div>
        )}

        {tab === "global" && loadingOlder && (
          <div className="py-4 text-center text-text-dim text-body">Loading older notes…</div>
        )}
      </div>
    </div>
    </InHomeFeed.Provider>
  );
}
