import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";
import { clipText } from "./utils";

const SETTINGS_KEY = "wrystr_notification_settings";

interface NotificationSettings {
  mentions: boolean;
  dms: boolean;
  zaps: boolean;
  followers: boolean;
}

const defaults: NotificationSettings = { mentions: true, dms: true, zaps: true, followers: true };

export function getNotificationSettings(): NotificationSettings {
  try {
    const stored = localStorage.getItem(SETTINGS_KEY);
    return stored ? { ...defaults, ...JSON.parse(stored) } : defaults;
  } catch {
    return defaults;
  }
}

export function saveNotificationSettings(settings: NotificationSettings): void {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

export async function ensurePermission(): Promise<boolean> {
  let granted = await isPermissionGranted();
  if (!granted) {
    const result = await requestPermission();
    granted = result === "granted";
  }
  return granted;
}

/**
 * What a notification was about. It travels in the notification and comes back with a click on it
 * (`launch.rs` reads and checks it, `launchCommands.ts` opens it). Keys and an id only, no text:
 * nothing here is shown.
 */
export interface NotificationTarget {
  /** The account it was for. */
  account: string;
  kind: "mention" | "dm" | "zap" | "follower";
  /** Who it is from, except for a zap. */
  pubkey?: string | null;
  /** The note, for a mention. */
  id?: string | null;
}

/** Someone else's name in a title of ours. */
const called = (name: string) => clipText(name, 40);

const send = (title: string, body: string, target: NotificationTarget) =>
  sendNotification({ title, body, extra: { ...target } });

/** `preview` is ready to show (`noteForNotification`). */
export async function notifyMention(authorName: string, preview: string, target: { account: string; pubkey: string; id: string }): Promise<void> {
  const settings = getNotificationSettings();
  if (!settings.mentions) return;
  if (!(await ensurePermission())) return;
  send(`${called(authorName)} mentioned you`, preview || "New mention", { kind: "mention", ...target });
}

/**
 * Deliberately title-only: no message body. Vega's whole point with DMs is that
 * they're encrypted, and an OS notification is the one place that content would
 * leave the app — onto a lock screen, a notification daemon's history, or a
 * screen being shared. The notification's job is "go look", and the message is
 * one click away.
 *
 * Takes no message content by design — mentions and zaps still show theirs,
 * which is public either way.
 */
export async function notifyDM(authorName: string, target: { account: string; pubkey: string }): Promise<void> {
  const settings = getNotificationSettings();
  if (!settings.dms) return;
  if (!(await ensurePermission())) return;
  send("New message", `from ${called(authorName).replace(/</g, "‹")}`, { kind: "dm", ...target });
}

export async function notifyZap(senderName: string, amount: number, target: { account: string }): Promise<void> {
  const settings = getNotificationSettings();
  if (!settings.zaps) return;
  if (!(await ensurePermission())) return;
  send(`${called(senderName)} zapped you`, `${amount.toLocaleString()} sats`, { kind: "zap", ...target });
}

export async function notifyFollower(followerName: string, target: { account: string; pubkey: string }): Promise<void> {
  const settings = getNotificationSettings();
  if (!settings.followers) return;
  if (!(await ensurePermission())) return;
  send(`${called(followerName)} followed you`, "You have a new follower", { kind: "follower", ...target });
}
