import type { NDKEvent } from "@nostr-dev-kit/ndk";
import { parseReceipt } from "./zapReceipt";

/** Which tab a notification belongs to. Zap receipts are kind 9735, followers are kind 3 contact lists that name you, the rest are mentions and replies. */
export type NotificationKind = "mention" | "zap" | "follower";
export function notificationKind(e: Pick<NDKEvent, "kind">): NotificationKind {
  return e.kind === 3 ? "follower" : e.kind === 9735 ? "zap" : "mention";
}

/** Who did the thing: the zapper for a receipt, else the event's author. */
export function actorOf(e: NDKEvent): string | null {
  return notificationKind(e) === "zap" ? parseReceipt(e).senderPubkey : e.pubkey;
}

export interface NotificationMutes {
  pubkeys: readonly string[];
  matchesWord: (content: string) => boolean;
}

/**
 * Whether an event is a notification for this account: not its own doing (a zap from its own key
 * included), and not from someone it muted; muted words apply to what people write. The Notifications
 * page, the badge and the desktop notifications all ask here. Until December 2026 only the page did,
 * so the badge counted what the page never shows and could not be cleared by looking.
 */
export function showsNotification(e: NDKEvent, account: string, mutes: NotificationMutes): boolean {
  const actor = actorOf(e);
  if (e.pubkey === account || actor === account) return false;
  if (actor && mutes.pubkeys.includes(actor)) return false;
  return !(notificationKind(e) === "mention" && mutes.matchesWord(e.content ?? ""));
}
