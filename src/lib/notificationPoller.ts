import { fetchMentions, fetchZapsReceived, fetchNewFollowers, fetchNewDMs, fetchProfile, ensureConnected } from "./nostr";
import type { NDKEvent } from "@nostr-dev-kit/ndk";
import { nameOf, shortNpub } from "./utils";
import { notifyMention, notifyZap, notifyFollower, notifyDM, getNotificationSettings } from "./notifications";
import { useNotificationsStore, mutesFor } from "../stores/notifications";
import { showsNotification } from "./notificationRules";
import { dbSaveNotifications, dbNewestNotificationTs } from "./db";
import { debug } from "./debug";
import { mayAnnounce } from "./messageRequests";
import { useMuteStore } from "../stores/mute";
import { noteForNotification } from "./notificationText";
import { withinTime } from "./timeLimit";

const POLL_INTERVAL = 60_000; // 60 seconds

/** How many of each a poll asks for. One that comes back full may have left some out. */
const MENTIONS = 10;
const ZAPS = 10;
const FOLLOWERS = 5;

/**
 * What this session has already taken as new, by account. The store alone cannot say: it keeps the
 * newest 200, and `since` is inclusive, so a newest mention (or follower) with 200 newer items of the
 * other kinds in front of it is cut from the store and returned by the relays again every minute.
 */
const taken = new Set<string>();
/** For tests: each starts as a new session. */
export const forgetTaken = () => taken.clear();

let intervalId: ReturnType<typeof setInterval> | null = null;
/** The first poll, a while after an account comes in; cancelled with the interval when it goes. */
let firstPollId: ReturnType<typeof setTimeout> | null = null;

// How far we've already notified for DMs, per account. Only a unix timestamp is
// stored — decrypted message content never leaves memory, unlike the other
// notification types which are cached in the DB for the Notifications view.
const DM_HIGHWATER_KEY = "wrystr_dm_notified_through";

export function dmHighWater(pubkey: string): number {
  const key = `${DM_HIGHWATER_KEY}:${pubkey}`;
  const raw = localStorage.getItem(key);
  const now = Math.floor(Date.now() / 1000);
  if (raw === null) {
    // First run on this account: start from now. Without this, the first poll
    // after upgrading would fire an OS notification for every DM ever received.
    localStorage.setItem(key, String(now));
    return now;
  }
  const parsed = parseInt(raw, 10);
  if (parsed <= now) return parsed;
  // Not a time up to now: start from now, and write it down so that every poll starts from the same.
  localStorage.setItem(key, String(now));
  return now;
}

export function setDmHighWater(pubkey: string, ts: number): void {
  localStorage.setItem(`${DM_HIGHWATER_KEY}:${pubkey}`, String(Math.min(ts, Math.floor(Date.now() / 1000))));
}

async function getProfileName(pubkey: string): Promise<string> {
  try {
    return nameOf(await fetchProfile(pubkey), pubkey);
  } catch { /* ignore */ }
  return shortNpub(pubkey);
}

/** A name inside a note. The notification does not wait long for one: it is not whose note it is. */
const nameInNote = (pubkey: string): Promise<string> =>
  withinTime(getProfileName(pubkey), 4000, "no name in time").catch(() => shortNpub(pubkey));

async function pollOnce(pubkey: string) {
  // Skip polling if no relays are connected — avoids empty results
  try {
    const connected = await ensureConnected();
    if (!connected) {
      debug.warn("notif:poll skipped — no relays connected");
      return;
    }
  } catch { return; }

  // What is saved and what is announced are two things: the page decides what it shows each time.
  const announced = (e: NDKEvent) => showsNotification(e, pubkey, mutesFor(pubkey));
  const isTaken = (what: string) => taken.has(`${pubkey}:${what}`);
  const take = (what: string) => { taken.add(`${pubkey}:${what}`); };
  // A poll that came back full: see the sweep below.
  let burst = false;
  let followersFrom: number | undefined;
  const now = Math.floor(Date.now() / 1000);
  const existingIds = new Set(
    useNotificationsStore.getState().notifications.map((e) => e.id!)
  );

  // Mentions
  try {
    const mentionsSince = (await dbNewestNotificationTs(pubkey, "mention")) ?? (now - 300);
    const mentions = await fetchMentions(pubkey, mentionsSince, MENTIONS);
    const newMentions = mentions.filter((e) => e.pubkey !== pubkey && !existingIds.has(e.id!) && !isTaken(e.id!));
    if (newMentions.length > 0) {
      for (const e of newMentions) take(e.id!);
      if (mentions.length >= MENTIONS) burst = true;
      dbSaveNotifications(newMentions.map((e) => JSON.stringify(e.rawEvent())), pubkey, "mention");
      // Into the store, so the badge counts them and the next poll knows them: `since` is inclusive, so
      // the relays return the newest one again every time. Until December 2026 this was a full sweep
      // instead, which reaches back seven days only: an older mention (found after a week away) never
      // got into the store and was announced every minute.
      useNotificationsStore.getState().addNotifications(newMentions, pubkey);
      for (const e of newMentions.filter(announced)) {
        const name = await getProfileName(e.pubkey);
        const preview = await noteForNotification(e.content ?? "", nameInNote);
        notifyMention(name, preview, { account: pubkey, pubkey: e.pubkey, id: e.id! }).catch(() => {});
      }
    }
  } catch { /* non-critical */ }

  // Zaps
  try {
    const zapsSince = (await dbNewestNotificationTs(pubkey, "zap")) ?? (now - 300);
    const zaps = await fetchZapsReceived(pubkey, ZAPS);
    // The first two polls can overlap, and return the same one.
    const newZaps = zaps.filter((e) => !existingIds.has(e.id!) && !isTaken(e.id!) && (e.created_at ?? 0) > zapsSince);
    if (newZaps.length > 0) {
      for (const e of newZaps) take(e.id!);
      if (newZaps.length >= ZAPS) burst = true;
      dbSaveNotifications(newZaps.map((e) => JSON.stringify(e.rawEvent())), pubkey, "zap");
      // Into the store too, or the badge learns of them only at the next open or restart.
      useNotificationsStore.getState().addNotifications(newZaps, pubkey);
      for (const e of newZaps.filter(announced)) {
        const desc = e.tags.find((t) => t[0] === "description")?.[1];
        let senderName = "Someone";
        let amount = 0;
        if (desc) {
          try {
            const zapReq = JSON.parse(desc) as { pubkey?: string; tags?: string[][] };
            if (zapReq.pubkey) senderName = await getProfileName(zapReq.pubkey);
            const amountTag = zapReq.tags?.find((t) => t[0] === "amount");
            if (amountTag?.[1]) amount = Math.round(parseInt(amountTag[1]) / 1000);
          } catch { /* malformed */ }
        }
        if (amount > 0) {
          notifyZap(senderName, amount, { account: pubkey }).catch(() => {});
        }
      }
    }
  } catch { /* non-critical */ }

  // New followers — dedup by pubkey, not event ID (kind 3 is replaceable, same
  // person produces a new event ID every time they update their contact list)
  try {
    const followersSince = (await dbNewestNotificationTs(pubkey, "follower")) ?? (now - 300);
    const followers = await fetchNewFollowers(pubkey, followersSince, FOLLOWERS);
    const existingFollowerPubkeys = new Set(
      useNotificationsStore.getState().notifications
        .filter((e) => e.kind === 3)
        .map((e) => e.pubkey)
    );
    // Taken as they are found: two relays can hold two lists of one person.
    const newFollowers = followers.filter((e) => {
      if (e.pubkey === pubkey || existingFollowerPubkeys.has(e.pubkey) || isTaken(`follower:${e.pubkey}`)) return false;
      take(`follower:${e.pubkey}`);
      return true;
    });
    if (newFollowers.length > 0) {
      if (followers.length >= FOLLOWERS) { burst = true; followersFrom = followersSince; }
      dbSaveNotifications(newFollowers.map((e) => JSON.stringify(e.rawEvent())), pubkey, "follower");
      // Into the store, so the next poll's dedup by person sees them and the badge counts them
      useNotificationsStore.getState().addNotifications(newFollowers, pubkey);
      for (const e of newFollowers) {
        if (announced(e)) notifyFollower(await getProfileName(e.pubkey), { account: pubkey, pubkey: e.pubkey }).catch(() => {});
        useNotificationsStore.getState().addNewFollower(e.pubkey, pubkey);
      }
    }
  } catch { /* non-critical */ }

  // More than one poll asks for, after a sleep or in a busy thread: the rest are older than what was
  // just saved, so no later poll would return them. One sweep brings them to the page and the badge,
  // unannounced; the followers among them are new from where they stood before this poll. After the three above, which it would otherwise overtake, and only for the account
  // still signed in: for another one the store would change over to it.
  if (burst && useNotificationsStore.getState().currentPubkey === pubkey) {
    useNotificationsStore.getState().fetchNotifications(pubkey, followersFrom).catch(() => {});
  }

  // Direct messages. Unlike the types above these are not written to the
  // notifications DB — DMs have their own view, and caching decrypted content
  // in a second place is not worth it for a badge. We only track how far we've
  // notified. Skipped entirely when the toggle is off so we don't pay for the
  // fetch and decrypt.
  try {
    if (getNotificationSettings().dms) {
      const since = dmHighWater(pubkey);
      // Two polls can return the same message.
      const newDMs = (await fetchNewDMs(pubkey, since, 20)).filter((e) => !isTaken(`dm:${e.id!}`));
      if (newDMs.length > 0) {
        for (const e of newDMs) take(`dm:${e.id!}`);
        debug.log(`[notif] ${newDMs.length} new DM(s) since ${since}`);
        // The mute list is the store's only while it is this account's.
        const mutes = useMuteStore.getState();
        const muted = new Set(mutes.listFor === pubkey ? mutes.mutedPubkeys : []);
        for (const e of newDMs) {
          // A stranger's message waits in Message requests without a word: spam from fresh keys
          // is what lands there, and it is not worth interrupting anyone for. Nor is anyone muted.
          if (!mayAnnounce(pubkey, e.pubkey, muted)) continue;
          const name = await getProfileName(e.pubkey);
          // Sender only — the decrypted body never leaves the DM view.
          notifyDM(name, { account: pubkey, pubkey: e.pubkey }).catch(() => {});
        }
        setDmHighWater(pubkey, Math.max(...newDMs.map((e) => e.created_at ?? since)));
      }
    }
  } catch { /* non-critical */ }
}

export function startNotificationPoller(pubkey: string) {
  stopNotificationPoller();

  // Instant: load cached notifications from DB (no flicker)
  useNotificationsStore.getState().loadFromDb(pubkey);

  // The full fetchNotifications() sweep is already called by the login flow
  // (loginWithNsec / loginWithPubkey / restoreSession) before this function runs.
  // Starting it again here would fire two concurrent 7-day sweeps on every login.
  // We only need the incremental pollOnce() loop from here on.

  // Delay the first poll to give the app and relays time to fully initialize.
  // 8s was too aggressive — it would fire a heavy fetchNotifications during the
  // initial feed load, contributing to the login memory spike.
  firstPollId = setTimeout(() => { firstPollId = null; pollOnce(pubkey).catch(() => {}); }, 90_000);
  intervalId = setInterval(() => pollOnce(pubkey).catch(() => {}), POLL_INTERVAL);
}

export function stopNotificationPoller() {
  // Until December 2026 the first poll was left to run: switching accounts within 90 seconds of
  // the last change ran a poll for the account that had gone, while the next one was in front.
  if (firstPollId !== null) {
    clearTimeout(firstPollId);
    firstPollId = null;
  }
  if (intervalId !== null) {
    clearInterval(intervalId);
    intervalId = null;
  }
}
