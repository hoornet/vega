import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, cleanup, within } from "@testing-library/react";
import type { PodcastEpisode } from "../../types/podcast";

// Every payment the wallet was asked for, as "episode:sats" (each episode has one node key), and
// a way to hold one back.
const wallet = vi.hoisted(() => ({ paid: [] as string[], hold: null as Promise<void> | null, fail: false, timeout: false }));
vi.mock("../../lib/lightning/nwc", async () => {
  const actual = await vi.importActual<typeof import("../../lib/lightning/nwc")>("../../lib/lightning/nwc");
  return {
    ...actual,
    payKeysendViaNWC: vi.fn(async (_uri: string, node: string, msats: number) => {
      wallet.paid.push(`${node[2]}:${msats / 1000}`);
      if (wallet.hold) await wallet.hold;
      if (wallet.fail) throw new Error("Insufficient balance");
      if (wallet.timeout) throw new actual.NwcTimeoutError("NWC payment");
      return "preimage";
    }),
  };
});

import { V4VIndicator } from "./V4VIndicator";
import { stopStreaming } from "../../lib/podcast/v4v";
import { usePodcastStore } from "../../stores/podcast";
import { useV4VStore } from "../../stores/v4v";
import { useToastStore } from "../../stores/toast";

const ep = (guid: string, over: Partial<PodcastEpisode> = {}) => ({
  guid, title: guid, showTitle: "Show", enclosureUrl: `https://pod.example/${guid}.mp3`,
  value: [{ name: guid, address: "02" + guid.repeat(64), split: 100 }], ...over,
}) as unknown as PodcastEpisode;
const a = ep("a");
const b = ep("b");
const player = () => usePodcastStore.getState();
const playing = () => act(async () => { player().setPlaybackState("playing"); });
const start = async (episode: PodcastEpisode) => { await act(async () => { player().play(episode); }); await playing(); };
const minutes = (n: number) => act(async () => { await vi.advanceTimersByTimeAsync(n * 60000 + 50); });

// Until December 2026 `play()` changed the episode and left the stream running, so episode A's
// makers went on being paid while B played, whoever B's were, and B's never were.
describe("streaming when another episode is played", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(wallet, { paid: [], hold: null, fail: false, timeout: false });
    localStorage.clear();
    localStorage.setItem("wrystr_nwc_uri", "nostr+walletconnect://wallet?relay=wss://r.example&secret=00");
    stopStreaming();
    player().stop();
    useToastStore.setState({ toasts: [] });
    useV4VStore.setState({ autoEnabled: true, perEpisodeCap: 1000, weeklyBudget: 10000, defaultRate: 10, history: [], capReachedReason: null, lastFailure: null, unconfirmedSats: 0 });
    render(<V4VIndicator />);
  });
  afterEach(() => { cleanup(); stopStreaming(); vi.useRealTimers(); });

  it("pays the episode that plays, with auto-stream on", async () => {
    await start(a);
    await minutes(5);
    await start(b);
    await minutes(10);
    expect(wallet.paid).toEqual(["a:50", "b:50", "b:50"]);
    expect(useV4VStore.getState().episodeSpent("a")).toBe(50);
    expect(useV4VStore.getState().episodeSpent("b")).toBe(100);
  });

  it("pays nobody while something without recipients plays", async () => {
    await start(a);
    await minutes(5);
    await start(ep("c", { value: undefined }));
    await minutes(30);
    expect(wallet.paid).toEqual(["a:50"]);
    expect(player().v4vStreaming).toBe(false);
    expect(useV4VStore.getState().round).toBeNull();
  });

  it("does not pay a paused episode when the next one plays", async () => {
    await start(a);
    await minutes(4);
    await act(async () => { player().pause(); });
    await start(b);
    await minutes(4);
    expect(wallet.paid).toEqual([]);
    await minutes(1);
    expect(wallet.paid).toEqual(["b:50"]);
  });

  it("stops, and starts nothing, when streaming was switched on by hand", async () => {
    useV4VStore.setState({ autoEnabled: false });
    await start(a);
    await act(async () => {
      const { startStreaming } = await import("../../lib/podcast/v4v");
      player().setV4VStreaming(true, startStreaming(a, 10, "nostr+walletconnect://w", () => {}, () => player().playbackState === "playing"));
    });
    await start(b);
    await minutes(10);
    expect(wallet.paid).toEqual([]);
    expect(player().v4vStreaming).toBe(false);
  });

  it("streams to the next episode after a cap stopped this one", async () => {
    useV4VStore.setState({ perEpisodeCap: 50 });
    await start(a);
    await minutes(6);
    expect(useV4VStore.getState().capReachedReason).toBe("Per-episode cap reached");
    await start(b);
    expect(useV4VStore.getState().capReachedReason).toBeNull();
    await minutes(5);
    expect(wallet.paid).toEqual(["a:50", "b:50"]);
  });

  it("does not carry a spent cap over to the next episode when the player was closed between", async () => {
    useV4VStore.setState({ perEpisodeCap: 50 });
    await start(a);
    await minutes(6);
    await act(async () => { player().stop(); });
    await act(async () => { useV4VStore.setState({ autoEnabled: false }); });
    await start(b);
    expect(useV4VStore.getState().capReachedReason).toBeNull();
  });

  it("goes on when the same episode is played again", async () => {
    await start(a);
    await minutes(3);
    await start(a);
    await minutes(2);
    expect(wallet.paid).toEqual(["a:50"]);
  });

  it("takes two shows' episodes with the same id for two episodes", async () => {
    await start(a);
    await minutes(4);
    await start(ep("a", { enclosureUrl: "https://other.example/a.mp3", value: [{ name: "Other", type: "node", address: "02" + "d".repeat(64), split: 100 }] }));
    await minutes(5);
    expect(wallet.paid).toEqual(["d:50"]);
  });

  // Cursor Bugbot on #287: auto-start still went by the guid alone.
  it("does not take streaming switched off on one show for the other's episode with the same id", async () => {
    await start(a);
    const ui = within(document.body);
    await act(async () => { ui.getByTitle("Value 4 Value").click(); });
    await act(async () => { ui.getByRole("switch", { name: "Stream sats" }).click(); });
    expect(player().v4vStreaming).toBe(false);
    await start(ep("a", { enclosureUrl: "https://other.example/a.mp3", value: [{ name: "Other", type: "node", address: "02" + "d".repeat(64), split: 100 }] }));
    await minutes(5);
    expect(wallet.paid).toEqual(["d:50"]);
  });

  it("says again that an episode has had its cap when it is played after another", async () => {
    useV4VStore.setState({ perEpisodeCap: 50, history: [{ episodeGuid: "a", episodeTitle: "a", showTitle: "Show", satsStreamed: 50, satsBoosted: 0, recipients: [], timestamp: Date.now() }] });
    await start(a);
    expect(useV4VStore.getState().capReachedReason).toBe("Per-episode cap reached");
    await start(b);
    expect(useV4VStore.getState().capReachedReason).toBeNull();
    await start(a);
    expect(useV4VStore.getState().capReachedReason).toBe("Per-episode cap reached");
    expect(wallet.paid).toEqual([]);
  });

  it("books a payment that lands after the switch to the episode that sent it, and to nothing on screen", async () => {
    let land: () => void = () => {};
    wallet.hold = new Promise((resolve) => { land = resolve; });
    wallet.timeout = true;
    await start(a);
    await minutes(5);
    await start(b);
    wallet.hold = null;
    await act(async () => { land(); await vi.advanceTimersByTimeAsync(10); });
    expect(useV4VStore.getState().episodeSpent("a")).toBe(50);
    expect(useV4VStore.getState().episodeSpent("b")).toBe(0);
    expect(useV4VStore.getState().unconfirmedSats).toBe(0);
  });

  it("says a late failure in a toast, not on the next episode's card", async () => {
    let land: () => void = () => {};
    wallet.hold = new Promise((resolve) => { land = resolve; });
    wallet.fail = true;
    await start(a);
    await minutes(5);
    await start(b);
    await act(async () => { land(); await vi.advanceTimersByTimeAsync(10); });
    expect(useV4VStore.getState().lastFailure).toBeNull();
    expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual(["Couldn't pay a: Insufficient balance."]);
  });

  // Orca on #287, this one and the next: what a late failure left behind for the next episode.
  it("still warns about the next episode's payment after a late failure to the same recipient", async () => {
    const host = (guid: string, d: string) => ep(guid, { value: [{ name: "Host", type: "node", address: "02" + d.repeat(64), split: 100 }] });
    let land: () => void = () => {};
    wallet.hold = new Promise((resolve) => { land = resolve; });
    wallet.fail = true;
    await start(host("a", "a"));
    await minutes(5);
    await start(host("b", "b"));
    await act(async () => { land(); await vi.advanceTimersByTimeAsync(10); });
    act(() => { useToastStore.setState({ toasts: [] }); });
    await minutes(5);
    expect(wallet.paid).toEqual(["a:50", "b:50"]);
    expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual(["Couldn't pay Host: Insufficient balance. Streaming goes on."]);
  });

  it("says a late boost failure in a toast, not on the next episode's card, and nothing about streaming", async () => {
    let land: () => void = () => {};
    wallet.hold = new Promise((resolve) => { land = resolve; });
    wallet.fail = true;
    await start(a);
    const ui = within(document.body);
    await act(async () => { ui.getByTitle("Value 4 Value").click(); });
    await act(async () => { ui.getByRole("button", { name: /boost/i }).click(); });
    expect(wallet.paid).toHaveLength(1);
    await start(b);
    await act(async () => { land(); await vi.advanceTimersByTimeAsync(10); });
    expect(useV4VStore.getState().lastFailure).toBeNull();
    expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual(["Couldn't pay a: Insufficient balance."]);
  });
});
