import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, act } from "@testing-library/react";
import type { PodcastEpisode } from "../../types/podcast";

vi.mock("../../lib/podcast/v4v", async () => {
  const actual = await vi.importActual<typeof import("../../lib/podcast/v4v")>("../../lib/podcast/v4v");
  return { ...actual, startStreaming: vi.fn(() => -1), stopStreaming: vi.fn() };
});

import { V4VIndicator } from "./V4VIndicator";
import { startStreaming } from "../../lib/podcast/v4v";
import { usePodcastStore } from "../../stores/podcast";
import { useV4VStore } from "../../stores/v4v";

const episode = {
  guid: "ep1", title: "Episode", showTitle: "Show",
  value: [{ name: "Host", address: "host@pay.example", split: 100 }],
} as unknown as PodcastEpisode;
const spent = (sats: number) => [{ episodeGuid: "ep1", episodeTitle: "Episode", showTitle: "Show", satsStreamed: sats, satsBoosted: 0, recipients: [], timestamp: Date.now() }];
const play = (state: "playing" | "paused") => act(() => { usePodcastStore.setState({ playbackState: state }); });

// Orca on #276: with auto-stream on, every play of an episode that had had its cap started
// streaming again, and every start said "Per-episode cap reached" in a toast.
describe("V4VIndicator: auto-start and a spent cap", () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("wrystr_nwc_uri", "nostr+walletconnect://wallet?relay=wss://r.example&secret=00");
    vi.mocked(startStreaming).mockClear();
    useV4VStore.setState({ autoEnabled: true, perEpisodeCap: 10, weeklyBudget: 100, history: spent(10) });
    usePodcastStore.setState({ currentEpisode: episode, playbackState: "paused", v4vStreaming: false });
  });

  it("tries once, not on every play", () => {
    render(<V4VIndicator />);
    play("playing");
    play("paused");
    play("playing");
    play("paused");
    play("playing");
    expect(startStreaming).toHaveBeenCalledTimes(1);
  });

  it("tries again once the limits leave something", () => {
    render(<V4VIndicator />);
    play("playing");
    play("paused");
    act(() => { useV4VStore.setState({ perEpisodeCap: 40 }); });
    play("playing");
    expect(startStreaming).toHaveBeenCalledTimes(2);
  });
});
