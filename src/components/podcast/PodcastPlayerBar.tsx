import { useRef, useEffect, useCallback, useState } from "react";
import type { PodcastEpisode } from "../../types/podcast";
import { usePodcastStore } from "../../stores/podcast";
import { publishNote } from "../../lib/nostr";
import { useUIStore } from "../../stores/ui";
import { useCanSign } from "../../stores/user";
import { stopStreaming } from "../../lib/podcast/v4v";
import { V4VIndicator } from "./V4VIndicator";

function formatTime(seconds: number): string {
  if (!seconds || !isFinite(seconds)) return "0:00";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function ShareButton({ episode }: { episode: PodcastEpisode | null }) {
  const canSign = useCanSign();
  const [state, setState] = useState<"idle" | "confirm" | "shared">("idle");

  if (!canSign) return null;

  const handleClick = useCallback(() => {
    if (!episode) return;
    if (state === "idle") {
      setState("confirm");
    } else if (state === "confirm") {
      const text = `Listening to ${episode.title} from ${episode.showTitle}\n\n${episode.enclosureUrl}`;
      publishNote(text).then(() => {
        setState("shared");
        setTimeout(() => setState("idle"), 3000);
      }).catch(() => setState("idle"));
    }
  }, [episode, state]);

  const handleCancel = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    setState("idle");
  }, []);

  return (
    <span className="shrink-0 flex items-center gap-1">
      <button
        onClick={handleClick}
        className={`text-ui transition-colors ${
          state === "shared" ? "text-success"
            : state === "confirm" ? "text-accent"
            : "text-text-dim hover:text-text"
        }`}
        title="Share what you're listening to"
      >
        {state === "shared" ? "shared" : state === "confirm" ? "publish?" : "share"}
      </button>
      {state === "confirm" && (
        <button onClick={handleCancel} aria-label="Cancel share" className="text-[10px] text-text-dim hover:text-text">×</button>
      )}
    </span>
  );
}

const RATES = [1, 1.5, 2];

/** The window's width in layout px, under the text-size zoom: the sideways `--window-h` (App.tsx). */
function useLayoutWidth(): number {
  const zoom = useUIStore((s) => s.fontSize) / 14;
  const [inner, setInner] = useState(() => window.innerWidth);
  useEffect(() => {
    const measure = () => setInner(window.innerWidth);
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);
  return inner / zoom;
}

export function PodcastPlayerBar() {
  const audioRef = useRef<HTMLAudioElement>(null);
  const saveTimerRef = useRef<number | null>(null);
  const [audioError, setAudioError] = useState<string | null>(null);

  // The bar is one row at every width. The seek bar was the only part that could give way, so it
  // went to nothing and the length ran into the speed button. Now the title gives way first, and
  // what says least goes as the window narrows: the word "vol", then the episode's length.
  const layoutWidth = useLayoutWidth();
  const compact = layoutWidth < 800;
  const tight = layoutWidth < 680;

  const episode = usePodcastStore((s) => s.currentEpisode);
  const playbackState = usePodcastStore((s) => s.playbackState);
  const currentTime = usePodcastStore((s) => s.currentTime);
  const duration = usePodcastStore((s) => s.duration);
  const playbackRate = usePodcastStore((s) => s.playbackRate);
  const volume = usePodcastStore((s) => s.volume);
  const playCounter = usePodcastStore((s) => s.playCounter);

  const {
    pause, resume, seek, setRate, setVolume,
    setPlaybackState, setCurrentTime, setDuration,
    saveProgress, stop,
  } = usePodcastStore.getState();

  // Drive audio element when episode changes
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !episode) return;

    setAudioError(null);
    setPlaybackState("loading");

    // Reset and set source — explicit load() is needed to clear error state
    // from a previous failed episode, otherwise WebView won't attempt the new URL
    audio.src = episode.enclosureUrl;
    audio.load();
    audio.playbackRate = playbackRate;
    audio.volume = volume;

    let loaded = false;

    // Wait for the audio to be ready, then seek + play
    const onCanPlay = () => {
      loaded = true;
      audio.removeEventListener("canplaythrough", onCanPlay);
      const savedPosition = usePodcastStore.getState().loadProgress(episode.guid);
      if (savedPosition > 0) {
        try { audio.currentTime = savedPosition; } catch { /* ignore */ }
      }
      audio.play().catch(() => setPlaybackState("paused"));
    };
    audio.addEventListener("canplaythrough", onCanPlay);

    // Timeout: if audio doesn't load within 15s, show helpful error and stop V4V
    const timeout = setTimeout(() => {
      if (!loaded) {
        audio.removeEventListener("canplaythrough", onCanPlay);
        setAudioError("Audio file not available — the podcast host may be down or the episode URL is broken.");
        setPlaybackState("paused");
        // Stop V4V streaming if it auto-started before the audio failed
        if (usePodcastStore.getState().v4vStreaming) {
          stopStreaming();
          usePodcastStore.getState().setV4VStreaming(false);
          usePodcastStore.getState().setV4VEnabled(false);
        }
      }
    }, 15000);

    return () => {
      clearTimeout(timeout);
      audio.removeEventListener("canplaythrough", onCanPlay);
    };
  }, [episode, playCounter]);

  // Sync playback rate
  useEffect(() => {
    if (audioRef.current) audioRef.current.playbackRate = playbackRate;
  }, [playbackRate]);

  // Sync volume
  useEffect(() => {
    if (audioRef.current) audioRef.current.volume = volume;
  }, [volume]);

  // Handle play/pause state changes
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !episode) return;

    if (playbackState === "playing" && audio.paused) {
      audio.play().catch(() => {});
    } else if (playbackState === "paused" && !audio.paused) {
      audio.pause();
    }
  }, [playbackState]);

  // Auto-save progress every 15s
  useEffect(() => {
    if (!episode) return;
    saveTimerRef.current = window.setInterval(() => {
      saveProgress();
    }, 15000);
    return () => {
      if (saveTimerRef.current) clearInterval(saveTimerRef.current);
    };
  }, [episode, playCounter]);

  // Space key to toggle play/pause — use audio element state, not store state
  useEffect(() => {
    if (!episode) return;
    const handler = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      // A slider is an <input> too, and keeps the focus after a click on the seek bar.
      const slider = target instanceof HTMLInputElement && target.type === "range";
      if (!slider && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (e.code === "Space") {
        e.preventDefault();
        const audio = audioRef.current;
        if (!audio) return;
        if (audio.paused) {
          audio.play().catch(() => {});
        } else {
          audio.pause();
          // Said here too: onPause ignores a pause while the player is "loading".
          pause();
        }
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [episode]);

  const handleTimeUpdate = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    setCurrentTime(audio.currentTime);
    // A seek within what is already loaded ends in `seeked`, with no `playing` after it: the player
    // stayed on "loading", one press did not pause it, and streaming counted no listening time.
    const audible = !audio.paused && !audio.seeking && audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA;
    if (audible && usePodcastStore.getState().playbackState === "loading") setPlaybackState("playing");
  }, []);

  const handleLoadedMetadata = useCallback(() => {
    if (audioRef.current) {
      setDuration(audioRef.current.duration);
    }
  }, []);

  const saveAndStop = useCallback(() => {
    // Sync current time from audio element before saving (store value may be stale)
    if (audioRef.current) {
      setCurrentTime(audioRef.current.currentTime);
      audioRef.current.pause();
      audioRef.current.removeAttribute("src");
    }
    saveProgress();
    stop();
  }, []);

  const handleEnded = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.removeAttribute("src");
    }
    stop();
  }, []);

  const handleSeek = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const t = parseFloat(e.target.value);
    seek(t);
    if (audioRef.current) {
      audioRef.current.currentTime = t;
      // Always resume after seeking — clicking the slider can trigger a pause event
      // before onChange fires, so checking state here is unreliable
      setPlaybackState("loading");
      audioRef.current.play().catch(() => {});
    }
  }, []);

  const cycleRate = useCallback(() => {
    const idx = RATES.indexOf(playbackRate);
    setRate(RATES[(idx + 1) % RATES.length]);
  }, [playbackRate]);

  const artwork = episode?.artworkUrl || episode?.showArtworkUrl;
  const progress = duration > 0 ? (currentTime / duration) * 100 : 0;

  return (
    <>
      <audio
        ref={audioRef}
        onTimeUpdate={handleTimeUpdate}
        onLoadedMetadata={handleLoadedMetadata}
        onEnded={handleEnded}
        onPlay={() => setPlaybackState("playing")}
        onPlaying={() => setPlaybackState("playing")}
        onPause={() => {
          const s = usePodcastStore.getState().playbackState;
          // Only mark paused if we were actually playing — ignore pause events from src changes
          if (s === "playing") setPlaybackState("paused");
        }}
        onWaiting={() => {
          const s = usePodcastStore.getState().playbackState;
          if (s === "playing") setPlaybackState("loading");
        }}
        onError={() => {
          const code = audioRef.current?.error?.code;
          const msg = audioRef.current?.error?.message;
          setAudioError(`Audio error ${code}: ${msg || "failed to load"}`);
          setPlaybackState("paused");
          if (usePodcastStore.getState().v4vStreaming) {
            stopStreaming();
            usePodcastStore.getState().setV4VStreaming(false);
            usePodcastStore.getState().setV4VEnabled(false);
          }
        }}
      />
      {!episode ? null : (
      <div data-player-bar className={`shrink-0 h-14 border-t border-border-subtle bg-bg flex items-center ${compact ? "gap-2 px-2" : "gap-3 px-3"}`}>
        {/* Artwork */}
        {artwork && (
          <img
            src={artwork}
            alt="Now playing artwork"
            className="w-10 h-10 rounded-sm object-cover shrink-0 bg-bg-raised"
            onError={(e) => { (e.target as HTMLImageElement).style.display = "none"; }}
          />
        )}

        {/* Title + show */}
        <div className="min-w-0 w-40" title={[episode.title, episode.showTitle].filter(Boolean).join(" · ")}>
          {/* The bar is 56px tall. Three stacked lines only fit at 16 + 20 + 16. */}
          {audioError && <div className="text-caption leading-4 text-danger truncate">{audioError}</div>}
          <div className="text-ui text-text truncate">{episode.title}</div>
          <div className="text-caption leading-4 text-text-dim truncate">{episode.showTitle}</div>
        </div>

        {/* Play/Pause */}
        <button
          onClick={() => playbackState === "playing" ? pause() : resume()}
          className="w-8 h-8 rounded-full border border-border flex items-center justify-center hover:bg-bg-hover transition-colors shrink-0"
          title={playbackState === "playing" ? "Pause" : "Play"}
        >
          {playbackState === "playing" ? (
            <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" className="text-text">
              <rect x="2" y="1" width="3" height="10" rx="0.5" />
              <rect x="7" y="1" width="3" height="10" rx="0.5" />
            </svg>
          ) : playbackState === "loading" ? (
            <span className="text-[10px] text-text-dim animate-pulse">…</span>
          ) : (
            <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" className="text-text ml-0.5">
              <polygon points="2,1 11,6 2,11" />
            </svg>
          )}
        </button>

        {/* Seek bar */}
        <div className="flex-1 flex items-center gap-2">
          <span className="text-caption text-text-dim w-12 text-right shrink-0">{formatTime(currentTime)}</span>
          <div className="flex-1 min-w-12 relative h-4 flex items-center">
            <div className="absolute inset-x-0 h-1 bg-border rounded-full">
              <div
                className="h-full bg-accent rounded-full transition-[width] duration-200"
                style={{ width: `${progress}%` }}
              />
            </div>
            <input
              type="range"
              aria-label="Position"
              aria-valuetext={`${formatTime(currentTime)} of ${formatTime(duration)}`}
              min={0}
              max={duration || 0}
              step={1}
              value={currentTime}
              onChange={handleSeek}
              className="absolute inset-0 w-full opacity-0 cursor-pointer"
            />
          </div>
          {!tight && <span className="text-caption text-text-dim w-12 shrink-0">{formatTime(duration)}</span>}
        </div>

        {/* Speed */}
        <button
          onClick={cycleRate}
          className="text-ui text-text-muted hover:text-accent transition-colors px-1 shrink-0"
          title="Playback speed"
        >
          {playbackRate}x
        </button>

        {/* Volume */}
        <div className="flex items-center gap-1 shrink-0">
          {!compact && <span aria-hidden="true" className="text-caption text-text-dim">vol</span>}
          <input
            type="range"
            aria-label="Volume"
            title="Volume"
            min={0}
            max={1}
            step={0.05}
            value={volume}
            onChange={(e) => setVolume(parseFloat(e.target.value))}
            className="w-16 accent-accent h-1 cursor-pointer"
          />
        </div>

        {/* V4V */}
        <V4VIndicator />

        {/* Share */}
        <ShareButton episode={episode} />

        {/* Close */}
        <button
          onClick={saveAndStop}
          aria-label="Stop and close player"
          className="text-text-dim hover:text-text transition-colors shrink-0 text-[14px]"
          title="Stop"
        >
          ×
        </button>
      </div>
      )}
    </>
  );
}
