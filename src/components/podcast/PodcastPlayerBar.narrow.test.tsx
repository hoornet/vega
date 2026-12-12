import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { render, screen, act } from "@testing-library/react";
import type { PodcastEpisode } from "../../types/podcast";
import { PodcastPlayerBar } from "./PodcastPlayerBar";
import { usePodcastStore } from "../../stores/podcast";
import { useUIStore } from "../../stores/ui";

const episode = {
  guid: "ep1", title: "Episode", showTitle: "Show", enclosureUrl: "https://audio.example/1.mp3",
} as unknown as PodcastEpisode;

const realWidth = window.innerWidth;
function setWindowWidth(px: number) {
  Object.defineProperty(window, "innerWidth", { value: px, configurable: true, writable: true });
  window.dispatchEvent(new Event("resize"));
}

// In a 920px window at the Large text size the seek bar had no width left and the episode's length
// ran into the speed button. jsdom has no layout, so the widths themselves were measured in
// Chromium and WebKitGTK; this holds what is left out, and when.
describe("PodcastPlayerBar in a narrow window", () => {
  beforeEach(() => {
    localStorage.clear();
    useUIStore.setState({ fontSize: 14 });
    setWindowWidth(1200);
    usePodcastStore.setState({ currentEpisode: episode, playbackState: "paused", currentTime: 0, duration: 6293 });
  });
  afterAll(() => setWindowWidth(realWidth));

  it("shows everything when there is room", () => {
    render(<PodcastPlayerBar />);
    expect(screen.getByText("vol")).toBeTruthy();
    expect(screen.getByText("1:44:53")).toBeTruthy();
  });

  it("drops the word first, then the length, and brings both back", () => {
    render(<PodcastPlayerBar />);
    act(() => setWindowWidth(790));
    expect(screen.queryByText("vol")).toBeNull();
    expect(screen.getByText("1:44:53")).toBeTruthy();
    act(() => setWindowWidth(670));
    expect(screen.queryByText("1:44:53")).toBeNull();
    act(() => setWindowWidth(1200));
    expect(screen.getByText("vol")).toBeTruthy();
    expect(screen.getByText("1:44:53")).toBeTruthy();
  });

  it("goes by the width left at the text size, not the window's own", () => {
    setWindowWidth(920);
    render(<PodcastPlayerBar />);
    expect(screen.getByText("vol")).toBeTruthy();
    act(() => useUIStore.setState({ fontSize: 17 }));
    expect(screen.queryByText("vol")).toBeNull();
  });

  it("names both sliders, also once the word is gone", () => {
    setWindowWidth(600);
    render(<PodcastPlayerBar />);
    expect(screen.getByRole("slider", { name: "Volume" })).toBeTruthy();
    expect(screen.getByRole("slider", { name: "Position" }).getAttribute("aria-valuetext")).toBe("0:00 of 1:44:53");
  });

  it("lets the title give way and keeps a seek bar to aim at", () => {
    render(<PodcastPlayerBar />);
    const block = screen.getByText("Episode").parentElement!;
    expect(block.className).not.toContain("shrink-0");
    expect(block.title).toBe("Episode · Show");
    // Audio from a note has no show.
    act(() => usePodcastStore.setState({ currentEpisode: { ...episode, showTitle: "" } }));
    expect(block.title).toBe("Episode");
    expect(screen.getByRole("slider", { name: "Position" }).parentElement!.className).toContain("min-w-12");
  });
});
