import { describe, it, expect, vi, beforeEach } from "vitest";

const sent = vi.hoisted(() => [] as Array<{ title: string; body: string; extra: unknown }>);
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: vi.fn(async () => true), requestPermission: vi.fn(),
  sendNotification: (o: { title: string; body: string; extra: unknown }) => { sent.push(o); },
}));

import { notifyMention, notifyDM, notifyZap, notifyFollower } from "./notifications";

const ME = "a".repeat(64);
const THEM = "b".repeat(64);
const NOTE = "c".repeat(64);
beforeEach(() => { sent.length = 0; localStorage.clear(); });

describe("what a notification carries for the click on it", () => {
  it("names the account, and what it was about", async () => {
    await notifyMention("Carol", "hi", { account: ME, pubkey: THEM, id: NOTE });
    await notifyDM("Carol", { account: ME, pubkey: THEM });
    await notifyZap("Carol", 21, { account: ME });
    await notifyFollower("Carol", { account: ME, pubkey: THEM });
    expect(sent.map((s) => s.extra)).toEqual([
      { account: ME, kind: "mention", pubkey: THEM, id: NOTE },
      { account: ME, kind: "dm", pubkey: THEM },
      { account: ME, kind: "zap" },
      { account: ME, kind: "follower", pubkey: THEM },
    ]);
  });

  it("says no more of a message than who it is from, with a long name cut and no markup", async () => {
    await notifyDM(`<b>${"x".repeat(100)}`, { account: ME, pubkey: THEM });
    expect(sent[0].title).toBe("New message");
    expect(sent[0].body).toMatch(/^from ‹b>x+…$/);
    expect(sent[0].body.length).toBeLessThan(50);
  });

  it("falls back to words of its own when a mention has no text", async () => {
    await notifyMention("Carol", "", { account: ME, pubkey: THEM, id: NOTE });
    expect(sent[0].body).toBe("New mention");
  });
});
