import { describe, it, expect, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import type { PodcastEpisode } from "../../types/podcast";
import { V4VDashboard } from "./V4VDashboard";
import { usePodcastStore } from "../../stores/podcast";
import { useV4VStore } from "../../stores/v4v";

const episode = {
  guid: "ep1", title: "Episode 279", showTitle: "Show",
  value: Array.from({ length: 9 }, (_, i) => ({ name: `R${i}`, address: `r${i}@pay.example`, split: 10 })),
} as unknown as PodcastEpisode;
const session = (sats: number) => ({ episodeGuid: "ep1", episodeTitle: "Episode 279", showTitle: "Show", satsStreamed: sats, satsBoosted: 0, recipients: [], timestamp: Date.now() });

describe("V4VDashboard: the cap card", () => {
  beforeEach(() => {
    localStorage.clear();
    // A limit stops the stream without clearing the player's flag: the card must win over it.
    usePodcastStore.setState({ currentEpisode: episode, v4vStreaming: true, playbackState: "playing" });
    useV4VStore.setState({
      perEpisodeCap: 40, weeklyBudget: 100, capReachedReason: "Per-episode cap reached",
      currentEpisodeSats: 15, history: [session(25), session(15)], round: null,
    });
  });

  // Cursor Bugbot on #276: the card showed this session's 15 while the cap counts all 40.
  it("says what the episode has had in all, and does not claim to be streaming", () => {
    render(<V4VDashboard />);
    expect(screen.getByText("40 sats streamed to this episode, across 9 recipients")).toBeTruthy();
    expect(screen.queryByText("Streaming")).toBeNull();
  });
});
