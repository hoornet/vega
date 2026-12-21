import { create } from "zustand";
import { useToastStore } from "./toast";

const STORAGE_KEY = "wrystr_v4v";
const MAX_HISTORY = 500;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Seconds listened since the last round went out, out of `length`; `sats` is what the round will
 * pay, already cut to what the limits leave. `limit` names the limit that cut it, when one did:
 * this round is then the last that limit allows.
 */
export interface StreamRound {
  listened: number;
  length: number;
  sats: number;
  paying: boolean;
  limit: "episode" | "week" | null;
}

export interface V4VHistoryEntry {
  /** One entry per streaming session, written as its payments land (`upsertHistoryEntry`). */
  id?: string;
  episodeGuid: string;
  episodeTitle: string;
  showTitle: string;
  satsStreamed: number;
  satsBoosted: number;
  recipients: { name: string; address: string; sats: number }[];
  timestamp: number;
}

interface V4VPersistedState {
  autoEnabled: boolean;
  perEpisodeCap: number;
  weeklyBudget: number;
  defaultRate: number;
  history: V4VHistoryEntry[];
}

interface V4VState extends V4VPersistedState {
  currentEpisodeSats: number;
  /** Of those, sats whose request went out but whose wallet answer never came: counted, since the sats left. */
  unconfirmedSats: number;
  /** The last payment that did not go out, for the dashboard; a toast says it once per stream or boost, and recipient. */
  lastFailure: { recipient: string; reason: string; at: number } | null;
  capReachedReason: string | null; // Set when a cap stops streaming
  /** Where the current round of streaming payments stands, for the countdown; null when not streaming. */
  round: StreamRound | null;

  // Computed
  weeklySpent: () => number;
  weeklyRemaining: () => number;
  /** Sats streamed to one episode, in every session (the history holds the current one too). */
  episodeSpent: (episodeGuid: string) => number;
  /** What streaming to this episode may still pay, and the limit that leaves the least. */
  allowance: (episodeGuid: string) => { left: number; limit: "episode" | "week" | null };

  // Actions
  setAutoEnabled: (v: boolean) => void;
  setPerEpisodeCap: (v: number) => void;
  setWeeklyBudget: (v: number) => void;
  setDefaultRate: (v: number) => void;
  setCapReachedReason: (reason: string | null) => void;
  addHistoryEntry: (entry: V4VHistoryEntry) => void;
  /** Writes the entry with this `id` again, or adds it: a streaming session is recorded as it pays, not only when it stops. */
  upsertHistoryEntry: (entry: V4VHistoryEntry & { id: string }) => void;
  addCurrentEpisodeSats: (amount: number, unconfirmed?: boolean) => void;
  resetCurrentEpisodeSats: () => void;
  setLastFailure: (failure: { recipient: string; reason: string } | null) => void;
  setRound: (round: StreamRound | null) => void;
}

function loadPersisted(): V4VPersistedState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { autoEnabled: false, perEpisodeCap: 0, weeklyBudget: 0, defaultRate: 10, history: [] };
    return JSON.parse(raw);
  } catch {
    return { autoEnabled: false, perEpisodeCap: 0, weeklyBudget: 0, defaultRate: 10, history: [] };
  }
}

function persist(state: V4VPersistedState) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch { /* ignore */ }
}

function getPersistable(s: V4VState): V4VPersistedState {
  return {
    autoEnabled: s.autoEnabled,
    perEpisodeCap: s.perEpisodeCap,
    weeklyBudget: s.weeklyBudget,
    defaultRate: s.defaultRate,
    history: s.history,
  };
}

const initial = loadPersisted();

export const useV4VStore = create<V4VState>((set, get) => ({
  ...initial,
  currentEpisodeSats: 0,
  unconfirmedSats: 0,
  lastFailure: null,
  capReachedReason: null,
  round: null,

  weeklySpent: () => {
    const cutoff = Date.now() - WEEK_MS;
    return get().history
      .filter((e) => e.timestamp > cutoff)
      .reduce((sum, e) => sum + e.satsStreamed + e.satsBoosted, 0);
  },

  weeklyRemaining: () => {
    const { weeklyBudget } = get();
    if (weeklyBudget <= 0) return Infinity;
    return Math.max(0, weeklyBudget - get().weeklySpent());
  },

  episodeSpent: (episodeGuid) =>
    get().history
      .filter((e) => e.episodeGuid === episodeGuid)
      .reduce((sum, e) => sum + e.satsStreamed, 0),

  allowance: (episodeGuid) => {
    const { perEpisodeCap } = get();
    const episodeLeft = perEpisodeCap > 0 ? Math.max(0, perEpisodeCap - get().episodeSpent(episodeGuid)) : Infinity;
    const weekLeft = get().weeklyRemaining();
    if (episodeLeft === Infinity && weekLeft === Infinity) return { left: Infinity, limit: null };
    return episodeLeft <= weekLeft ? { left: episodeLeft, limit: "episode" } : { left: weekLeft, limit: "week" };
  },

  setAutoEnabled: (v) => {
    const { perEpisodeCap, weeklyBudget } = get();
    if (v && (perEpisodeCap <= 0 || weeklyBudget <= 0)) {
      useToastStore.getState().addToast(
        "Set per-episode cap and weekly budget before enabling auto-stream",
        "warning",
      );
      return;
    }
    set({ autoEnabled: v });
    persist(getPersistable({ ...get(), autoEnabled: v }));
  },

  setPerEpisodeCap: (v) => {
    set({ perEpisodeCap: v });
    const s = { ...get(), perEpisodeCap: v };
    if (s.autoEnabled && v <= 0) {
      set({ autoEnabled: false });
      s.autoEnabled = false;
    }
    persist(getPersistable(s));
  },

  setWeeklyBudget: (v) => {
    set({ weeklyBudget: v });
    const s = { ...get(), weeklyBudget: v };
    if (s.autoEnabled && v <= 0) {
      set({ autoEnabled: false });
      s.autoEnabled = false;
    }
    persist(getPersistable(s));
  },

  setDefaultRate: (v) => {
    set({ defaultRate: v });
    persist(getPersistable({ ...get(), defaultRate: v }));
  },

  setCapReachedReason: (reason) => set({ capReachedReason: reason }),

  addHistoryEntry: (entry) => {
    const history = [entry, ...get().history].slice(0, MAX_HISTORY);
    set({ history });
    persist(getPersistable({ ...get(), history }));
  },

  upsertHistoryEntry: (entry) => {
    const rest = get().history.filter((e) => e.id !== entry.id);
    const history = [entry, ...rest].slice(0, MAX_HISTORY);
    set({ history });
    persist(getPersistable({ ...get(), history }));
  },

  addCurrentEpisodeSats: (amount, unconfirmed = false) => {
    set((s) => ({ currentEpisodeSats: s.currentEpisodeSats + amount, unconfirmedSats: s.unconfirmedSats + (unconfirmed ? amount : 0) }));
  },

  resetCurrentEpisodeSats: () => set({ currentEpisodeSats: 0, unconfirmedSats: 0, lastFailure: null, capReachedReason: null }),

  setLastFailure: (failure) => set({ lastFailure: failure ? { ...failure, at: Date.now() } : null }),

  setRound: (round) => set({ round }),
}));
