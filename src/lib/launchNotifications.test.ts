import { describe, it, expect, vi, beforeEach } from "vitest";
import type { NDKEvent } from "@nostr-dev-kit/ndk";
import type { NotificationTarget } from "./notifications";

// A clicked desktop notification, handed over through the launch queue: it opens what it was about,
// for the account it was for, unless a dialog or unsent text holds it.

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => []) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
const opener = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("./db", () => ({ dbSaveNotifications: vi.fn(), dbLoadNotifications: vi.fn(async () => []), dbMarkNotificationRead: vi.fn(), dbNewestNotificationTs: vi.fn(async () => null) }));
vi.mock("./nostrLinks", async (importOriginal) => ({ ...(await importOriginal<typeof import("./nostrLinks")>()), openNostrReference: opener.open }));

import { runLaunchCommand } from "./launchCommands";
import { useUIStore } from "../stores/ui";
import { useToastStore } from "../stores/toast";
import { useNotificationsStore } from "../stores/notifications";
import { setCurrentAccount } from "./currentAccount";
import { holdUnsentText } from "./unsentText";

const ME = "a".repeat(64);
const THEM = "b".repeat(64);
const NOTE = "c".repeat(64);
const note = { id: NOTE, pubkey: THEM, kind: 1 } as NDKEvent;

const click = (kind: NotificationTarget["kind"], more: Partial<NotificationTarget> = {}) =>
  runLaunchCommand({ notification: { account: ME, kind, pubkey: THEM, id: kind === "mention" ? NOTE : null, ...more } });
const ui = () => useUIStore.getState();
const toasts = () => useToastStore.getState().toasts.map((t) => t.message);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  opener.open.mockReset().mockResolvedValue({ status: "opened" });
  document.body.innerHTML = "";
  setCurrentAccount(ME);
  useUIStore.setState({ currentView: "feed", viewStack: [], selectedNote: null, selectedPubkey: null, pendingDMPubkey: null });
  useToastStore.setState({ toasts: [] });
  useNotificationsStore.setState({ notifications: [], readIds: new Set(), unreadCount: 0, currentPubkey: ME });
});

describe("a clicked notification", () => {
  it("opens the note that mentioned you, and Back leads to where you were", () => {
    useNotificationsStore.setState({ notifications: [note] });
    click("mention");
    expect(ui().currentView).toBe("thread");
    expect(ui().selectedNote?.id).toBe(NOTE);
    expect(opener.open).not.toHaveBeenCalled();
    ui().goBack();
    expect(ui().currentView).toBe("feed");
  });

  it("looks the note up when it is not held", async () => {
    click("mention");
    expect(opener.open.mock.calls[0][0]).toEqual({ kind: "note", id: NOTE, author: THEM, relays: [] });
    await settle();
    expect(toasts()).toEqual([]);
  });

  it("marks the note read once it has opened, and not before", async () => {
    const isRead = () => useNotificationsStore.getState().isRead(NOTE);
    useNotificationsStore.setState({ notifications: [note], unreadCount: 1 });
    const letGo = holdUnsentText("reply");
    click("mention");
    expect(isRead()).toBe(false);
    letGo();
    click("mention");
    expect(isRead()).toBe(true);
    expect(useNotificationsStore.getState().unreadCount).toBe(0);
  });

  it("marks a note that had to be looked up read when it opened, not when it was not found", async () => {
    const isRead = () => useNotificationsStore.getState().isRead(NOTE);
    opener.open.mockResolvedValueOnce({ status: "not-found", what: "note", hintsUnasked: false });
    click("mention");
    await settle();
    expect(isRead()).toBe(false);
    click("mention");
    await settle();
    expect(isRead()).toBe(true);
  });

  it("opens nothing from a lookup that ends under another account or over unsent text", () => {
    click("mention");
    const stillWanted = opener.open.mock.calls[0][1] as () => boolean;
    expect(stillWanted()).toBe(true);
    const letGo = holdUnsentText("reply");
    expect(stillWanted()).toBe(false);
    letGo();
    setCurrentAccount(THEM);
    expect(stillWanted()).toBe(false);
  });

  it("clicked twice is one step", () => {
    useNotificationsStore.setState({ notifications: [note] });
    click("mention");
    click("mention");
    expect(ui().viewStack).toHaveLength(1);
    click("follower");
    click("follower");
    expect(ui().viewStack).toHaveLength(2);
  });

  it("opens the conversation, the new follower, and Notifications for a zap", () => {
    click("dm");
    expect([ui().currentView, ui().pendingDMPubkey]).toEqual(["dm", THEM]);
    ui().goBack();
    expect(ui().currentView).toBe("feed");
    click("follower");
    expect([ui().currentView, ui().selectedPubkey]).toEqual(["profile", THEM]);
    click("zap", { pubkey: null });
    expect(ui().currentView).toBe("notifications");
  });

  it("opens nothing under another account, and says why", () => {
    setCurrentAccount(THEM);
    for (const kind of ["mention", "dm", "follower", "zap"] as const) click(kind);
    expect(ui().currentView).toBe("feed");
    expect(opener.open).not.toHaveBeenCalled();
    expect(toasts()).toEqual(["That notification was for another account. Switch to it to see what it was about."]);
  });

  it("is held by an open dialog and by unsent text, and says so", () => {
    document.body.innerHTML = '<div role="dialog" aria-modal="true"></div>';
    click("dm");
    expect(toasts()).toEqual(["A dialog is open, so Vega didn't open the notification. Close it, then find it in Notifications or Messages."]);
    document.body.innerHTML = "";
    useToastStore.setState({ toasts: [] });
    const letGo = holdUnsentText("message");
    click("dm");
    letGo();
    expect(toasts()).toEqual(["Your message isn't sent yet, so Vega didn't open the notification. Send or clear it first."]);
    expect(ui().currentView).toBe("feed");
  });
});
