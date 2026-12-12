import { useState, useCallback, useEffect, useId, useRef } from "react";
import { episodeKey, usePodcastStore } from "../../stores/podcast";
import { useV4VStore } from "../../stores/v4v";
import { useUIStore } from "../../stores/ui";
import { startStreaming, stopStreaming, boost } from "../../lib/podcast/v4v";
import { capSentence, clock, roundPercent, roundSentence, secondsLeft } from "../../lib/podcast/streamRound";
import { SwitchControl } from "../shared/Switch";
import { Button } from "../shared/Button";
import { Zap } from "lucide-react";
import { usePopoverDismiss, type DismissReason } from "../../hooks/usePopoverDismiss";

const NWC_KEY = "wrystr_nwc_uri";

/** Streaming counts listening time: a second counts only while the episode plays. */
const isListening = () => usePodcastStore.getState().playbackState === "playing";

// Track which episodes have shown the nudge this session (not persisted)
const nudgedGuids = new Set<string>();

export function V4VIndicator() {
  const streamId = useId();
  // Closes on Escape and on a click outside, like every other popover. It was toggle-only.
  const rootRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closePopover = useCallback((reason: DismissReason) => {
    setOpen(false);
    if (reason === "escape") triggerRef.current?.focus();
  }, []);
  // The whole player bar counts as "inside": with the popover open and sats
  // streaming, the first click on play or pause must not be the one that
  // only closes it.
  const insideRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    insideRef.current = rootRef.current?.closest<HTMLElement>("[data-player-bar]") ?? rootRef.current;
  });
  const [boostAmount, setBoostAmount] = useState("100");
  const [boosting, setBoosting] = useState(false);
  const [showNudge, setShowNudge] = useState(false);
  const nudgeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const episode = usePodcastStore((s) => s.currentEpisode);
  const v4vSatsPerMinute = usePodcastStore((s) => s.v4vSatsPerMinute);
  const v4vStreaming = usePodcastStore((s) => s.v4vStreaming);
  const v4vTotalStreamed = usePodcastStore((s) => s.v4vTotalStreamed);
  const playbackState = usePodcastStore((s) => s.playbackState);
  const { setV4VEnabled, setV4VStreaming, addStreamedSats } = usePodcastStore.getState();

  // Tracks when the user explicitly turned off streaming mid-episode.
  // Prevents the auto-start effect from re-engaging until a new episode loads.
  const userDisabledRef = useRef(false);
  // Auto-start found nothing left to stream to this episode. Every play started it
  // again, and every start said "Per-episode cap reached" in a toast: after a pause, after
  // a seek, for an episode paid weeks ago. Tried again once the limits leave something.
  const cappedRef = useRef(false);

  const autoEnabled = useV4VStore((s) => s.autoEnabled);
  const defaultRate = useV4VStore((s) => s.defaultRate);
  const capReachedReason = useV4VStore((s) => s.capReachedReason);
  const perEpisodeCap = useV4VStore((s) => s.perEpisodeCap);
  const weeklyBudget = useV4VStore((s) => s.weeklyBudget);
  // A limit stops streaming in the streaming code, which does not reach the player store, so
  // `v4vStreaming` stays true: the switch read "on" over a stream that had stopped.
  const streamingNow = v4vStreaming && !capReachedReason;
  const round = useV4VStore((s) => s.round);
  // Buffering holds the countdown too, but says nothing: it is not the listener's doing.
  const stopped = playbackState === "paused" || playbackState === "idle";

  const nwcUri = localStorage.getItem(NWC_KEY) ?? "";
  const hasWallet = !!nwcUri;
  const hasRecipients = episode?.value && episode.value.length > 0;

  const currentKey = episode ? episodeKey(episode) : null;

  // A new episode starts over: streaming switched off, or a cap found spent, was the last one's.
  useEffect(() => {
    userDisabledRef.current = false;
    cappedRef.current = false;
  }, [currentKey]);

  // Auto-start streaming when autoEnabled and V4V episode starts playing
  useEffect(() => {
    if (
      autoEnabled &&
      playbackState === "playing" &&
      hasRecipients &&
      hasWallet &&
      !v4vStreaming &&
      !userDisabledRef.current &&
      episode &&
      !(cappedRef.current && useV4VStore.getState().allowance(episode.guid).left <= 0)
    ) {
      const intervalId = startStreaming(
        episode,
        defaultRate,
        nwcUri,
        (amount) => addStreamedSats(amount),
        isListening,
      );
      if (intervalId >= 0) {
        setV4VStreaming(true, intervalId);
        setV4VEnabled(true);
      } else {
        cappedRef.current = true;
      }
    }
  }, [playbackState, currentKey, autoEnabled]);

  // Show nudge when a V4V episode starts playing and streaming is off (manual mode)
  useEffect(() => {
    if (
      playbackState === "playing" &&
      episode?.value &&
      episode.value.length > 0 &&
      !v4vStreaming &&
      !autoEnabled &&
      !nudgedGuids.has(episode.guid)
    ) {
      nudgedGuids.add(episode.guid);
      setShowNudge(true);
      nudgeTimer.current = setTimeout(() => setShowNudge(false), 5000);
    }
    return () => {
      if (nudgeTimer.current) clearTimeout(nudgeTimer.current);
    };
  }, [playbackState, episode?.guid, v4vStreaming, autoEnabled]);

  const toggleStreaming = useCallback(() => {
    if (!episode || !hasWallet) return;

    if (streamingNow) {
      userDisabledRef.current = true;
      stopStreaming();
      setV4VStreaming(false);
      setV4VEnabled(false);
    } else {
      userDisabledRef.current = false;
      const rate = autoEnabled ? defaultRate : v4vSatsPerMinute;
      const intervalId = startStreaming(
        episode,
        rate,
        nwcUri,
        (amount) => addStreamedSats(amount),
        isListening,
      );
      if (intervalId >= 0) {
        setV4VStreaming(true, intervalId);
        setV4VEnabled(true);
      }
    }
  }, [episode, streamingNow, v4vSatsPerMinute, defaultRate, autoEnabled, nwcUri, hasWallet]);

  const handleBoost = useCallback(async () => {
    if (!episode || !hasWallet || boosting) return;
    const amount = parseInt(boostAmount);
    if (!amount || amount <= 0) return;

    setBoosting(true);
    const isCurrent = () => {
      const now = usePodcastStore.getState().currentEpisode;
      return !!now && episodeKey(now) === episodeKey(episode);
    };
    const paid = await boost(episode, amount, nwcUri, isCurrent);
    if (paid > 0) addStreamedSats(paid);
    setBoosting(false);
  }, [episode, boostAmount, nwcUri, hasWallet, boosting]);

  usePopoverDismiss(insideRef, open, closePopover);

  if (!episode) return null;

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        ref={triggerRef}
        aria-expanded={open}
        onClick={() => { setOpen(!open); setShowNudge(false); }}
        className={`relative text-ui px-1.5 py-0.5 rounded-sm transition-colors flex items-center gap-1 ${
          capReachedReason
            ? "text-text-dim bg-border/50"
            : v4vStreaming
              ? "text-zap bg-zap/10"
              : hasRecipients
                ? "text-zap bg-zap/10 hover:bg-zap/20"
                : "text-text-dim hover:text-text"
        }`}
        title="Value 4 Value"
      >
        {v4vStreaming && autoEnabled && (
          <span className="text-micro text-accent bg-accent/15 px-1 rounded-sm font-medium">AUTO</span>
        )}
        {capReachedReason
          ? `⚡ ${v4vTotalStreamed} sats (capped)`
          : v4vStreaming
            ? `⚡ ${v4vTotalStreamed} sats`
            : hasRecipients ? "⚡ V4V" : "V4V"
        }
        {/* How long until the next payment, in listening time. The first one comes after five
            minutes, and the counter alone sat at 0 until then, which looked broken. */}
        {v4vStreaming && round && !capReachedReason && (
          <>
            <span className="text-caption text-text-muted tabular-nums">
              · {round.paying ? "paying…" : stopped ? "paused" : clock(secondsLeft(round))}
            </span>
            <span aria-hidden="true" className="absolute inset-x-1 bottom-0 h-0.5 rounded-full bg-zap/20 overflow-hidden">
              <span
                className="block h-full bg-zap motion-safe:transition-[width] motion-safe:duration-1000 motion-safe:ease-linear"
                style={{ width: `${round.paying ? 100 : roundPercent(round)}%` }}
              />
            </span>
          </>
        )}
      </button>

      {/* Brief nudge when V4V episode starts — once per episode per session */}
      {showNudge && (
        <div
          className="absolute bottom-full right-0 mb-2 px-3 py-2 bg-warning/15 border border-warning/30 rounded-lg text-caption text-warning whitespace-nowrap z-50 animate-fade-in cursor-pointer"
          onClick={() => { setShowNudge(false); setOpen(true); }}
        >
          ⚡ This episode supports V4V — stream sats to the creators
        </div>
      )}

      {open && (
        <div className="absolute bottom-full right-0 mb-2 w-56 bg-bg border border-border rounded-lg shadow-lg p-3 z-50">
          <div className="flex items-center justify-between mb-2">
            <div className="text-caption text-text font-medium">Value 4 Value</div>
            <button
              onClick={() => { setOpen(false); useUIStore.getState().openView("v4v"); }}
              className="text-caption text-accent hover:text-accent-hover transition-colors"
            >
              open v4v ↗
            </button>
          </div>

          {!hasWallet && (
            <div className="text-caption text-text-muted mb-2">
              <button type="button" onClick={() => useUIStore.getState().openSettings("wallet")} className="text-accent underline underline-offset-2 hover:text-accent-hover transition-colors">Connect a wallet</button> to stream sats.
            </div>
          )}

          {!hasRecipients && hasWallet && (
            <div className="text-caption text-text-dim mb-2">
              This episode has no V4V recipients.
            </div>
          )}

          {hasWallet && hasRecipients && (
            <>
              {/* Toggle */}
              <div className="flex items-center justify-between mb-2">
                <label id={`${streamId}-label`} htmlFor={streamId} className="text-caption text-text-muted cursor-pointer">Stream sats</label>
                <SwitchControl id={streamId} size="sm" checked={streamingNow} onChange={() => toggleStreaming()} aria-labelledby={`${streamId}-label`} />
              </div>
              {streamingNow && round && (
                <p className="text-caption text-text-muted mb-2">{roundSentence(round, !stopped)}</p>
              )}
              {capReachedReason && (
                <p className="text-caption text-text-muted mb-2">{capSentence(capReachedReason, perEpisodeCap, weeklyBudget)}</p>
              )}

              {/* Recipients */}
              {episode.value && episode.value.length > 0 && (
                <div className="mb-2 border-t border-border-subtle pt-2">
                  <div className="text-micro text-text-dim mb-1">Sats go to:</div>
                  {episode.value.map((r, i) => {
                    const totalSplit = episode.value!.reduce((s, v) => s + v.split, 0);
                    const pct = totalSplit > 0 ? Math.round((r.split / totalSplit) * 100) : 0;
                    return (
                      <div key={i} className="flex items-center justify-between text-caption">
                        <span className="text-text-muted truncate">{r.name || r.address?.slice(0, 12) + "…"}</span>
                        <span className="text-text-dim shrink-0 ml-1">{pct}%</span>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Boost */}
              <div className="flex items-center gap-1 border-t border-border-subtle pt-2">
                <input
                  type="number"
                  value={boostAmount}
                  onChange={(e) => setBoostAmount(e.target.value)}
                  className="w-16 bg-bg-raised border border-border-strong rounded-lg px-1.5 py-0.5 text-caption text-text"
                  min="1"
                />
                <Button size="sm" onClick={handleBoost} busy={boosting}><Zap className="text-zap" />Boost</Button>
              </div>

              {v4vTotalStreamed > 0 && (
                <div className="text-micro text-text-dim mt-2">
                  Total streamed: {v4vTotalStreamed} sats
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
