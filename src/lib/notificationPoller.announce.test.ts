import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// What the poller announces, through the real notification code and the real store: only the relays,
// the cache and the plugin are played here.
type Raw = { id: string; pubkey: string; kind: number; created_at: number; content: string; tags: string[][] };
const relays = vi.hoisted(() => ({ mentions: [] as unknown[], zaps: [] as unknown[], followers: [] as unknown[] }));
const desktop = vi.hoisted(() => ({ sent: [] as string[] }));
const cache = vi.hoisted(() => ({ newest: {} as Record<string, number> }));
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: async () => true, requestPermission: vi.fn(),
  sendNotification: (o: { title: string }) => { desktop.sent.push(o.title); },
}));
vi.mock("./nostr", () => ({
  fetchMentions: vi.fn(async (_p: string, since: number) => (relays.mentions as Raw[]).filter((e) => e.created_at >= since)),
  fetchZapsReceived: vi.fn(async () => relays.zaps), fetchNewFollowers: vi.fn(async () => relays.followers), fetchNewDMs: vi.fn(async () => []),
  fetchProfile: vi.fn(async () => ({ name: "Carol" })), ensureConnected: vi.fn(async () => true),
  fetchReplaceableList: vi.fn(), publishReplaceableList: vi.fn(),
}));
vi.mock("./db", () => ({
  dbSaveNotifications: (raws: string[], _o: string, type: string) => {
    for (const r of raws) cache.newest[type] = Math.max(cache.newest[type] ?? 0, (JSON.parse(r) as Raw).created_at);
  },
  dbNewestNotificationTs: async (_o: string, type: string) => cache.newest[type] ?? null,
  dbLoadNotifications: async () => [], dbMarkNotificationRead: () => {},
}));

import { startNotificationPoller, stopNotificationPoller } from "./notificationPoller";
import { useNotificationsStore } from "../stores/notifications";
import { useMuteStore } from "../stores/mute";

const ME = "a".repeat(64);
const DAY = 86_400;
const now = () => Math.floor(Date.now() / 1000);
const mention = (id: string, at: number) => {
  const raw: Raw = { id: id.repeat(64), pubkey: "b".repeat(64), kind: 1, created_at: at, content: "hello", tags: [["p", ME]] };
  return { ...raw, rawEvent: () => raw };
};
const minutes = (n: number) => vi.advanceTimersByTimeAsync(n * 60_000);

beforeEach(() => {
  vi.useFakeTimers();
  relays.mentions = []; relays.zaps = []; relays.followers = []; desktop.sent = []; cache.newest = { mention: now() - 9 * DAY, zap: now() };
  localStorage.clear();
  useNotificationsStore.setState({ notifications: [], currentPubkey: ME, unreadCount: 0, readIds: new Set() });
  useMuteStore.setState({ mutedPubkeys: [], mutedKeywords: [], listFor: ME });
});
afterEach(() => { stopNotificationPoller(); vi.useRealTimers(); });

describe("the poller announces a mention once", () => {
  it.each([["today's", 0], ["one from eight days ago, found after a week away", 8 * DAY]])("%s", async (_which, age) => {
    startNotificationPoller(ME);
    relays.mentions = [mention("1", now() - age)];
    await minutes(10);
    expect(desktop.sent).toEqual(["Carol mentioned you"]);
    expect(useNotificationsStore.getState().unreadCount).toBe(1);
  });

  it("and a newer one after it", async () => {
    startNotificationPoller(ME);
    relays.mentions = [mention("1", now() - 8 * DAY)];
    await minutes(3);
    relays.mentions = [...relays.mentions, mention("2", now())];
    await minutes(3);
    expect(desktop.sent).toEqual(["Carol mentioned you", "Carol mentioned you"]);
    expect(useNotificationsStore.getState().unreadCount).toBe(2);
  });
});

describe("what the page does not show is neither announced nor counted", () => {
  const BAD = "d".repeat(64);
  const from = (id: string, pubkey: string, content = "hello") => {
    const raw: Raw = { id: id.repeat(64), pubkey, kind: 1, created_at: now(), content, tags: [["p", ME]] };
    return { ...raw, rawEvent: () => raw };
  };
  const zapFrom = (id: string, sender: string) => {
    const raw: Raw = { id: id.repeat(64), pubkey: "e".repeat(64), kind: 9735, created_at: now() + 1, content: "", tags: [["description", JSON.stringify({ pubkey: sender, tags: [["amount", "21000"]] })]] };
    return { ...raw, rawEvent: () => raw };
  };
  const unread = () => useNotificationsStore.getState().unreadCount;

  it("someone muted, a muted word, and your own zap", async () => {
    useMuteStore.setState({ mutedPubkeys: [BAD], mutedKeywords: ["airdrop"], listFor: ME });
    startNotificationPoller(ME);
    relays.mentions = [from("1", BAD), from("2", "b".repeat(64), "free airdrop now"), from("3", "b".repeat(64))];
    relays.zaps = [zapFrom("4", ME), zapFrom("5", BAD), zapFrom("6", "b".repeat(64))];
    await minutes(3);
    expect(desktop.sent).toEqual(["Carol mentioned you", "Carol zapped you"]);
    expect(unread()).toBe(2);
    // Kept all the same: unmuted, they are there.
    expect(useNotificationsStore.getState().notifications).toHaveLength(6);
  });

  it("a muted person who follows you", async () => {
    useMuteStore.setState({ mutedPubkeys: [BAD], listFor: ME });
    startNotificationPoller(ME);
    const follows = (id: string, pubkey: string) => ({ ...from(id, pubkey), kind: 3, rawEvent: () => ({ ...from(id, pubkey).rawEvent(), kind: 3 }) });
    relays.followers = [follows("1", BAD), follows("2", "b".repeat(64))];
    await minutes(3);
    expect(desktop.sent).toEqual(["Carol followed you"]);
  });

  it("the count follows a mute and an unmute at once", async () => {
    startNotificationPoller(ME);
    relays.mentions = [from("1", BAD), from("3", "b".repeat(64))];
    await minutes(3);
    expect(unread()).toBe(2);
    useMuteStore.setState({ mutedPubkeys: [BAD] });
    expect(unread()).toBe(1);
    useMuteStore.setState({ mutedPubkeys: [] });
    expect(unread()).toBe(2);
  });

  it("another account's mute list is not this one's", async () => {
    useMuteStore.setState({ mutedPubkeys: [BAD], listFor: "f".repeat(64) });
    startNotificationPoller(ME);
    relays.mentions = [from("1", BAD)];
    await minutes(3);
    expect(desktop.sent).toHaveLength(1);
    expect(unread()).toBe(1);
  });
});
