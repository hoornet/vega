import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { NDKEvent } from "@nostr-dev-kit/ndk";

// What the poller announces, through the real notification code and the real store: only the relays,
// the cache and the plugin are played here.
type Raw = { id: string; pubkey: string; kind: number; created_at: number; content: string; tags: string[][] };
const relays = vi.hoisted(() => ({ mentions: [] as unknown[], zaps: [] as unknown[], followers: [] as unknown[], dms: [] as unknown[] }));
const desktop = vi.hoisted(() => ({ sent: [] as string[] }));
const cache = vi.hoisted(() => ({ newest: {} as Record<string, number>, ahead: [] as string[] }));
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: async () => true, requestPermission: vi.fn(),
  sendNotification: (o: { title: string }) => { desktop.sent.push(o.title); },
}));
vi.mock("./nostr", () => ({
  // Newest first, and no more than asked for, as a relay answers.
  fetchMentions: vi.fn(async (_p: string, since: number, limit: number) => (relays.mentions as Raw[]).filter((e) => e.created_at >= since).sort((a, b) => b.created_at - a.created_at).slice(0, limit)),
  fetchZapsReceived: vi.fn(async (_p: string, limit: number) => relays.zaps.slice(0, limit)), fetchNewFollowers: vi.fn(async (_p: string, since: number, limit: number) => (relays.followers as Raw[]).filter((e) => e.created_at >= since).slice(0, limit)), fetchNewDMs: vi.fn(async (_p: string, since: number) => (relays.dms as Raw[]).filter((e) => e.created_at > since)),
  fetchProfile: vi.fn(async () => ({ name: "Carol" })), ensureConnected: vi.fn(async () => true),
  fetchReplaceableList: vi.fn(), publishReplaceableList: vi.fn(),
}));
vi.mock("./db", () => ({
  dbSaveNotifications: (raws: string[], _o: string, type: string) => {
    for (const r of raws) {
      const at = (JSON.parse(r) as Raw).created_at;
      // As the query answers (`newest_notification`): up to now.
      if (at > Date.now() / 1000) cache.ahead.push(type);
      else cache.newest[type] = Math.max(cache.newest[type] ?? 0, at);
    }
  },
  dbNewestNotificationTs: async (_o: string, type: string) => cache.newest[type] ?? null,
  dbLoadNotifications: async () => [], dbMarkNotificationRead: () => {},
}));

import { startNotificationPoller, stopNotificationPoller, forgetTaken } from "./notificationPoller";
import { useNotificationsStore } from "../stores/notifications";
import { useMuteStore } from "../stores/mute";
import { fetchNewDMs, fetchZapsReceived } from "./nostr";

const ME = "a".repeat(64);
const DAY = 86_400;
const now = () => Math.floor(Date.now() / 1000);
const mention = (id: string, at: number) => {
  const raw: Raw = { id: id.repeat(64), pubkey: "b".repeat(64), kind: 1, created_at: at, content: "hello", tags: [["p", ME]] };
  return { ...raw, rawEvent: () => raw };
};
const minutes = (n: number) => vi.advanceTimersByTimeAsync(n * 60_000);

beforeEach(() => {
  forgetTaken();
  vi.useFakeTimers();
  relays.mentions = []; relays.zaps = []; relays.followers = []; relays.dms = []; desktop.sent = []; cache.ahead = []; cache.newest = { mention: now() - 9 * DAY, zap: now() };
  localStorage.clear();
  useNotificationsStore.setState({ notifications: [], currentPubkey: ME, unreadCount: 0, readIds: new Set(), newFollowersCount: 0, newFollowerPubkeys: new Set() });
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

describe("a poll that comes back full", () => {
  it("is followed by one sweep, so the page and the badge have the rest, unannounced", async () => {
    startNotificationPoller(ME);
    const B = "b".repeat(64);
    relays.mentions = Array.from({ length: 25 }, (_, i) => {
      const raw: Raw = { id: i.toString(16).padStart(64, "7"), pubkey: B, kind: 1, created_at: now() - 100 + i, content: "hello", tags: [["p", ME]] };
      return { ...raw, rawEvent: () => raw };
    });
    await minutes(5);
    expect(desktop.sent).toHaveLength(10);
    expect(useNotificationsStore.getState().notifications).toHaveLength(25);
    expect(useNotificationsStore.getState().unreadCount).toBe(25);
  });

  const event = (kind: number, n: number, at: number, pubkey = "b".repeat(64)) => {
    const raw: Raw = { id: `${kind}${n}`.padStart(64, "0"), pubkey, kind, created_at: at, content: "", tags: kind === 9735 ? [["description", JSON.stringify({ pubkey: "b".repeat(64), tags: [["amount", "21000"]] })]] : [["p", ME]] };
    return { ...raw, rawEvent: () => raw };
  };

  it("of zaps, the same", async () => {
    startNotificationPoller(ME);
    relays.zaps = Array.from({ length: 25 }, (_, i) => event(9735, i, now() + 50 - i));
    await minutes(5);
    expect(desktop.sent).toHaveLength(10);
    expect(useNotificationsStore.getState().notifications).toHaveLength(25);
  });

  it("of followers, the same", async () => {
    startNotificationPoller(ME);
    relays.followers = Array.from({ length: 8 }, (_, i) => event(3, i, now() + 50 - i, i.toString(16).padStart(64, "c")));
    await minutes(5);
    expect(desktop.sent).toHaveLength(5);
    expect(useNotificationsStore.getState().notifications).toHaveLength(8);
    // On the badge too: new is judged by where the followers stood before the poll.
    expect(useNotificationsStore.getState().newFollowerPubkeys.size).toBe(8);
  });

  // Seen on v0.17.0 RC7: Harpo's first poll ran after a switch to another account, and one of Harpo's
  // new followers stayed on the other account's Notifications badge over an empty page.
  it("runs no poll for an account that has gone, the first one included", async () => {
    startNotificationPoller(ME);
    stopNotificationPoller();
    useNotificationsStore.setState({ currentPubkey: "f".repeat(64) });
    relays.followers = [event(3, 1, now(), "c".repeat(64))];
    relays.mentions = [mention("1", now())];
    await minutes(3);
    expect(desktop.sent).toEqual([]);
    expect(useNotificationsStore.getState().newFollowerPubkeys.size).toBe(0);
  });

  it("holds a follower found for an account that went while the poll was on its way", async () => {
    startNotificationPoller(ME);
    relays.followers = [event(3, 1, now(), "c".repeat(64))];
    useNotificationsStore.setState({ currentPubkey: "f".repeat(64) });
    await minutes(2);
    expect(useNotificationsStore.getState().newFollowerPubkeys.size).toBe(0);
  });

  it("does not sweep for an account that is no longer signed in", async () => {
    startNotificationPoller(ME);
    useNotificationsStore.setState({ currentPubkey: "f".repeat(64) });
    relays.mentions = Array.from({ length: 12 }, (_, i) => {
      const raw: Raw = { id: i.toString(16).padStart(64, "8"), pubkey: "b".repeat(64), kind: 1, created_at: now() + i, content: "hello", tags: [["p", ME]] };
      return { ...raw, rawEvent: () => raw };
    });
    await minutes(2);
    expect(useNotificationsStore.getState().currentPubkey).toBe("f".repeat(64));
  });

  it("a mention behind 200 newer items is announced once, though the store cannot hold it", async () => {
    const B = "b".repeat(64);
    useNotificationsStore.setState({
      notifications: Array.from({ length: 200 }, (_, i) => ({ id: i.toString(16).padStart(64, "9"), pubkey: B, kind: 9735, created_at: now() + 1000 + i, content: "", tags: [] }) as unknown as NDKEvent),
    });
    startNotificationPoller(ME);
    const raw: Raw = { id: "c".repeat(63) + "0", pubkey: B, kind: 1, created_at: now() - 8 * DAY, content: "hello", tags: [["p", ME]] };
    relays.mentions = [{ ...raw, rawEvent: () => raw }];
    await minutes(10);
    expect(useNotificationsStore.getState().notifications.some((e) => e.id === raw.id)).toBe(false);
    expect(desktop.sent).toEqual(["Carol mentioned you"]);
  });

  it("and so is a follower", async () => {
    useNotificationsStore.setState({ notifications: Array.from({ length: 200 }, (_, i) => event(9735, 1000 + i, now() + 1000 + i)) as unknown as NDKEvent[] });
    startNotificationPoller(ME);
    relays.followers = [event(3, 1, now(), "c".repeat(64))];
    await minutes(10);
    expect(useNotificationsStore.getState().notifications.some((e) => e.kind === 3)).toBe(false);
    expect(desktop.sent).toEqual(["Carol followed you"]);
  });
});

describe("one event from two polls, or one person from two relays", () => {
  const event = (id: string, kind: number, at: number, tags: string[][]) => {
    const raw: Raw = { id: id.repeat(64), pubkey: "b".repeat(64), kind, created_at: at, content: "", tags };
    return { ...raw, rawEvent: () => raw };
  };

  it("a zap is announced once by two polls at the same time", async () => {
    // The first runs at one minute and the second half a minute later: the relays take longer than that.
    const slow = async () => { await new Promise((done) => setTimeout(done, 45_000)); return relays.zaps as NDKEvent[]; };
    vi.mocked(fetchZapsReceived).mockImplementationOnce(slow).mockImplementationOnce(slow);
    relays.zaps = [event("1", 9735, now() + 5, [["description", JSON.stringify({ pubkey: "b".repeat(64), tags: [["amount", "21000"]] })]])];
    startNotificationPoller(ME);
    await minutes(4);
    expect(desktop.sent).toHaveLength(1);
    expect(useNotificationsStore.getState().notifications).toHaveLength(1);
  });

  it("a message is announced once by two polls at the same time", async () => {
    const who = "d".repeat(64);
    const slow = async () => { await new Promise((done) => setTimeout(done, 45_000)); return relays.dms as NDKEvent[]; };
    vi.mocked(fetchNewDMs).mockImplementationOnce(slow).mockImplementationOnce(slow);
    localStorage.setItem(`wrystr_dm_answered_${ME}`, JSON.stringify([who]));
    localStorage.setItem(`wrystr_dm_notified_through:${ME}`, String(now()));
    relays.dms = [{ id: "1".repeat(64), pubkey: who, kind: 14, created_at: now() + 5, content: "hi", tags: [["p", ME]] }];
    startNotificationPoller(ME);
    await minutes(4);
    expect(desktop.sent).toHaveLength(1);
  });

  it("a follower with two lists is announced once", async () => {
    relays.followers = [event("1", 3, now() + 5, [["p", ME]]), event("2", 3, now() + 4, [["p", ME], ["p", "x"]])];
    startNotificationPoller(ME);
    await minutes(3);
    expect(desktop.sent).toHaveLength(1);
    expect(useNotificationsStore.getState().notifications).toHaveLength(1);
  });
});

describe("announcements across polls when clocks differ", () => {
  const later = () => now() + 15 * 60;
  const KNOWN = "d".repeat(64);
  const dm = (id: string, at: number) => ({ id: id.repeat(64), pubkey: KNOWN, kind: 14, created_at: at, content: "hi", tags: [["p", ME]] });
  const markOf = () => Number(localStorage.getItem(`wrystr_dm_notified_through:${ME}`));

  it("announces each mention once", async () => {
    startNotificationPoller(ME);
    relays.mentions = [mention("1", later())];
    await minutes(3);
    relays.mentions.push(mention("2", now()));
    await minutes(2);
    relays.mentions.push(mention("3", now()));
    await minutes(3);
    expect(desktop.sent).toEqual(["Carol mentioned you", "Carol mentioned you", "Carol mentioned you"]);
    expect(cache.ahead).toEqual(["mention"]);
  });

  it("counts new followers on a refresh", async () => {
    const list = (who: string, at: number) => { const raw: Raw = { id: who.repeat(64), pubkey: who.repeat(64), kind: 3, created_at: at, content: "", tags: [["p", ME]] }; return { ...raw, rawEvent: () => raw } as unknown as NDKEvent; };
    cache.newest = { follower: now() - DAY };
    useNotificationsStore.setState({ notifications: [list("e", later())] });
    relays.followers = [list("f", now() - 60)];
    await Promise.all([useNotificationsStore.getState().fetchNotifications(ME), minutes(1)]);
    expect([...useNotificationsStore.getState().newFollowerPubkeys]).toEqual(["f".repeat(64)]);
  });

  it("announces each message once", async () => {
    localStorage.setItem(`wrystr_dm_answered_${ME}`, JSON.stringify([KNOWN]));
    localStorage.setItem(`wrystr_dm_notified_through:${ME}`, String(now()));
    relays.dms = [dm("1", later())];
    startNotificationPoller(ME);
    await minutes(5);
    expect(desktop.sent).toHaveLength(1);
    expect(markOf()).toBeLessThanOrEqual(now());
    relays.dms.push(dm("2", now()));
    await minutes(3);
    expect(desktop.sent).toHaveLength(2);
  });

  it("brings the saved time for messages back to now", async () => {
    localStorage.setItem(`wrystr_dm_answered_${ME}`, JSON.stringify([KNOWN]));
    localStorage.setItem(`wrystr_dm_notified_through:${ME}`, String(later()));
    startNotificationPoller(ME);
    await minutes(3);
    expect(markOf()).toBeLessThanOrEqual(now());
    relays.dms = [dm("1", now())];
    await minutes(2);
    expect(desktop.sent).toHaveLength(1);
  });
});
