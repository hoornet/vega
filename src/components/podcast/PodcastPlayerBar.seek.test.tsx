import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import type { PodcastEpisode } from "../../types/podcast";
import { PodcastPlayerBar } from "./PodcastPlayerBar";
import { usePodcastStore } from "../../stores/podcast";

const episode = {
  guid: "ep1", title: "Episode", showTitle: "Show", enclosureUrl: "https://audio.example/1.mp3",
} as unknown as PodcastEpisode;
const state = () => usePodcastStore.getState().playbackState;

/** What the element says about itself; jsdom plays nothing. */
function audioIs(audio: HTMLAudioElement, is: { paused?: boolean; seeking?: boolean; readyState?: number }) {
  for (const [key, value] of Object.entries({ paused: false, seeking: false, readyState: 4, ...is })) {
    Object.defineProperty(audio, key, { value, configurable: true });
  }
}

// WebKitGTK, seeking within what is loaded: `seeking`, `seeked`, and no `playing`.
describe("PodcastPlayerBar: after a seek", () => {
  let audio: HTMLAudioElement;
  beforeEach(() => {
    localStorage.clear();
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    usePodcastStore.setState({ currentEpisode: episode, playbackState: "idle", currentTime: 0, duration: 1200 });
    const { container } = render(<PodcastPlayerBar />);
    audio = container.querySelector("audio")!;
    audioIs(audio, {});
    fireEvent.playing(audio);
    fireEvent.change(screen.getAllByRole("slider")[0], { target: { value: "700" } });
  });
  afterEach(() => vi.restoreAllMocks());

  it("is playing again once the audio moves on", () => {
    expect(state()).toBe("loading");
    fireEvent.seeked(audio);
    fireEvent.timeUpdate(audio);
    expect(state()).toBe("playing");
    expect(screen.getByTitle("Pause")).toBeTruthy();
  });

  it("is paused by the space bar while it is still loading", () => {
    audioIs(audio, { readyState: 2 });
    fireEvent.keyDown(window, { code: "Space" });
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
    audioIs(audio, { paused: true });
    fireEvent.pause(audio);
    expect(state()).toBe("paused");
    expect(screen.getByTitle("Play")).toBeTruthy();
  });

  it.each([
    ["still seeking", { seeking: true }],
    ["out of data", { readyState: 2 }],
    ["paused", { paused: true }],
  ])("stays loading while the audio is %s", (_, is) => {
    audioIs(audio, is);
    fireEvent.timeUpdate(audio);
    expect(state()).toBe("loading");
  });
});
