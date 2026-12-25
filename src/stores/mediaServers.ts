import { create } from "zustand";
import { fetchReplaceableList, publishReplaceableList, type ListResult } from "../lib/nostr";
import { type LoadOutcome } from "../lib/listLoad";
import { useToastStore } from "./toast";
import { forThisAccount } from "../lib/toastActions";
import { askAboutList, askedAlready, checkFirst, listReturned, useListQuestionStore, whatItHolds, type ListQuestion } from "./listQuestion";
import { currentAccount, stillAccount } from "../lib/currentAccount";
import { confirmedByOwner, emptyList, isUnconfirmed, standingOf, startedEmpty, savedAsReadOnly, surelyNone, type ListSnapshot } from "../lib/lists";
import { parseStoredBase } from "../lib/contacts";
import {
  hasServerChanges, noServerChanges, parseServerChanges, recordServerChange, serversInTags, withServerChanges,
  type MediaServer, type ServerChange, type ServerChanges,
} from "../lib/mediaServers";
import { withinTime } from "../lib/timeLimit";
import { debug } from "../lib/debug";

// The account's Blossom servers (BUD-03, kind 10063): where its uploads go.
// Kept as the bookmark list is: per account, the relays' list as last read
// (the base) and what this device changed since (the changes). Shown and
// used is the base with the changes applied; published is the same, built
// from the newest list the relays hold, and only once they have been read.
// See `stores/bookmark.ts` and the contact list rule.

const SERVER_LIST_KIND = 10063;
const baseKey = (pubkey: string) => `wrystr_media_servers_${pubkey}`;
const changesKey = (pubkey: string) => `wrystr_media_server_changes_${pubkey}`;
/** This computer's own setting: the list has no place for it. */
const builtInKey = (pubkey: string) => `wrystr_media_built_in_${pubkey}`;

/** What storage would not take (it is full), for this session. Read back from storage, an older list would decide where files go. */
const unsaved = new Map<string, string>();
function read(key: string): string | null {
  try { return unsaved.get(key) ?? localStorage.getItem(key); } catch { return null; }
}
function write(key: string, value: string): void {
  try { localStorage.setItem(key, value); unsaved.delete(key); } catch { unsaved.set(key, value); }
}
function erase(key: string): void {
  unsaved.delete(key);
  try { localStorage.removeItem(key); } catch { /* nothing to remove */ }
}
const loadBase = (pubkey: string): ListSnapshot | null => parseStoredBase(read(baseKey(pubkey)));
const saveBase = (pubkey: string, base: ListSnapshot) => write(baseKey(pubkey), JSON.stringify(base));
const loadChanges = (pubkey: string): ServerChanges => parseServerChanges(read(changesKey(pubkey)));
const saveChanges = (pubkey: string, changes: ServerChanges) => write(changesKey(pubkey), JSON.stringify(changes));
const builtInAllowed = (pubkey: string): boolean => read(builtInKey(pubkey)) === "true";

/** This account's servers as this device knows them. */
const serversOf = (pubkey: string): MediaServer[] => serversInTags(withServerChanges(loadBase(pubkey)?.tags ?? [], loadChanges(pubkey)));

interface MediaServersState {
  /** The current account's servers, the preferred one first. */
  servers: MediaServer[];
  /** Whether a file may go to the built-in service when none of the account's own servers took it. */
  builtInToo: boolean;
  /** How the last read of the list ended; "unreachable" when it is not known and nothing was read before. */
  listOutcome: LoadOutcome;
  /**
   * Whether the list shown is a saved one still to be reviewed. "ask" when the
   * review can be opened, "unread" while no relay has answered. No file is
   * uploaded in either.
   */
  unconfirmed: "no" | "unread" | "ask";
  /** The account all of the above is about. */
  listFor: string | null;
  /** Another account is signed in, or none: show what is known of it and read its list. */
  accountChanged: (pubkey: string | null) => void;
  /** Read the list. Settles when it was read: what is published after that, if anything, goes on by itself. */
  loadServers: (pubkey: string) => Promise<void>;
  changeServers: (change: ServerChange) => void;
  setBuiltInToo: (allowed: boolean) => void;
  /** Ask the relays again, and open the review of the saved list if it is still needed. */
  checkList: () => Promise<void>;
  /** The account was removed from this computer. */
  forgetAccount: (pubkey: string) => void;
}

const FAILED = "publish:mediaServers";
const NO_ANSWER = "Nothing was uploaded: none of your relays answered, so Vega could not check whether you have a media server of your own. Try again once a relay is connected.";
const NOT_READ = "Your media servers are changed on this computer, but the list on your relays could not be read, so your other apps do not know yet. Vega will try again when it next starts.";

// How many changes each account has made in this session. A publish clears
// the record only if none was made while it was on its way.
const revisions = new Map<string, number>();
/** Accounts with no list known here for which some relay answered that it has none, and another never answered. */
const partlyAnswered = new Set<string>();
/** Accounts for which every relay asked answered, in this session, that there is no list. */
const saidNone = new Set<string>();
/** What the relays said last about an account's list. */
const answers = new Map<string, ListResult>();
/** Each account's latest read of this session, under way or done, and when it began. */
const reads = new Map<string, { at: number; done: Promise<void> }>();
/** How long a read is good for when a file is attached. Another app can change the list while Vega runs, and nothing tells Vega. */
const READ_GOOD_FOR_MS = 60_000;
/** A signer that never answers must not hold up every later change. Long enough for someone to approve on a phone. */
const PUBLISH_LIMIT_MS = 120_000;
/** A list signed this many seconds before it was out went through someone's hands, and another app may have published one since. */
const SIGNED_LONG_AGO_S = 10;
/** When not every relay answered, they are asked again: the silent one may hold the list. */
const ASK_AGAIN_MS = [10_000, 60_000];

let setState: (patch: Partial<MediaServersState>) => void = () => {};

function show(pubkey: string): void {
  if (stillAccount(pubkey)) setState({ servers: serversOf(pubkey), builtInToo: builtInAllowed(pubkey), listFor: pubkey, unconfirmed: unconfirmed(pubkey) });
}

function unconfirmed(pubkey: string): "no" | "unread" | "ask" {
  const base = loadBase(pubkey);
  if (!isUnconfirmed(base)) return "no";
  return standingOf(answers.get(pubkey) ?? { status: "unknown" }, base) === "ask" ? "ask" : "unread";
}

/** The review of this account's saved list; null when there is none to open. */
function questionFor(pubkey: string): ListQuestion | null {
  const base = loadBase(pubkey);
  const read = answers.get(pubkey);
  if (!base || !read || unconfirmed(pubkey) !== "ask") return null;
  const lines = serversInTags(base.tags).map((server) => ({ text: server.host }));
  const settle = (list: ListSnapshot, done: string) => {
    saveBase(pubkey, list);
    show(pubkey);
    if (hasServerChanges(loadChanges(pubkey))) { publishInTurn(pubkey, "retry"); return; }
    const toasts = useToastStore.getState();
    toasts.removeByKey(FAILED);
    toasts.addToast(done, "success");
  };
  return {
    list: "mediaServers", account: pubkey, lines, mayStartEmpty: surelyNone(read), silent: read.status === "none" ? read.down : undefined,
    holds: whatItHolds(base, ["server"], [[lines.length, "server", "servers"]]),
    notNow: "files you attach are not uploaded, and changes to the list are kept on this computer.",
    stands: () => isUnconfirmed(loadBase(pubkey)),
    use: () => settle(confirmedByOwner(base), "Your media servers are confirmed."),
    startEmpty: () => settle(startedEmpty(), "Your list of media servers is empty now."),
  };
}

function sayNotPublished(pubkey: string, message: string): void {
  useToastStore.getState().addToast(message, "error", {
    key: FAILED,
    action: forThisAccount("Try again", () => publishInTurn(pubkey, "retry"), pubkey),
  });
}

/** The base after a read; see the mute store's `settleBase`. */
function settleBase(pubkey: string, result: ListResult): ListSnapshot | null {
  const base = loadBase(pubkey);
  if (result.status === "found" && (!base || result.list.createdAt >= base.createdAt)) { saveBase(pubkey, result.list); listReturned("mediaServers", pubkey); return result.list; }
  if (result.status === "none" && !base) { const first = emptyList(); saveBase(pubkey, first); return first; }
  return base;
}

/**
 * Ask the relays for this account's list and take in what they say. Null when
 * that failed, or when another account is signed in by now. It publishes
 * nothing and waits for nothing but the relays: an upload waits for this, and
 * must not wait with a publish for a signer that may never answer.
 */
async function askRelays(pubkey: string): Promise<ListResult | null> {
  let result: ListResult;
  try {
    result = await fetchReplaceableList(SERVER_LIST_KIND, pubkey);
  } catch (err) {
    debug.warn("[Vega] Failed to read the media server list:", err);
    if (stillAccount(pubkey)) { show(pubkey); setState({ listOutcome: "error" }); }
    return null;
  }
  if (!stillAccount(pubkey)) return null;
  const base = settleBase(pubkey, result);
  answers.set(pubkey, result);
  if (result.status === "none") saidNone.add(pubkey);
  show(pubkey);
  if (!base && result.status === "unknown" && result.partly) partlyAnswered.add(pubkey); else partlyAnswered.delete(pubkey);
  setState({ listOutcome: base && standingOf(result, base) !== "unread" ? "answered" : "unreachable" });
  return result;
}

// One publish at a time, as for the bookmarks, but for each account: one
// account's publish that waits for its signer must not hold up the next one's.
const turns = new Map<string, Promise<void>>();
function publishInTurn(pubkey: string, why: "start" | "change" | "retry"): void {
  const turn = (turns.get(pubkey) ?? Promise.resolve()).then(() => publishChanges(pubkey, why).catch((err) => { debug.warn("[Vega] Media servers could not be brought in line:", err); }));
  turns.set(pubkey, turn);
}

/**
 * Publish what was changed here, on top of the list the relays hold now: the
 * one way a change goes out. At the start, a moment after a change, and from
 * "Try again".
 */
async function publishChanges(pubkey: string, why: "start" | "change" | "retry"): Promise<void> {
  if (!stillAccount(pubkey) || !hasServerChanges(loadChanges(pubkey))) return;
  const answer = await askRelays(pubkey);
  if (!stillAccount(pubkey)) return;
  const base = loadBase(pubkey) ?? (saidNone.has(pubkey) ? emptyList() : null);
  const standing = answer ? standingOf(answer, base) : "unread";
  if (!base || standing === "unread") {
    if (why !== "start") sayNotPublished(pubkey, NOT_READ);
    return;
  }
  if (standing === "ask") {
    const question = questionFor(pubkey);
    if (question && !savedAsReadOnly(pubkey) && (why !== "start" || !askedAlready("mediaServers", pubkey))) askAboutList(question, checkFirst("media servers"), FAILED);
    return;
  }

  const revision = revisions.get(pubkey) ?? 0;
  const tags = withServerChanges(base.tags, loadChanges(pubkey));
  const publishing = publishReplaceableList(SERVER_LIST_KIND, pubkey, base, tags);
  // Taken in whenever it comes, also after the time limit below: someone may approve it an hour later.
  const takenIn = publishing.then((date) => takeIn(pubkey, base, date === null ? null : { tags, content: base.content, createdAt: date }, revision, why));
  takenIn.catch(() => {}); // said below, unless the limit was said already
  try {
    await withinTime(publishing, PUBLISH_LIMIT_MS, "the signer did not answer");
    await takenIn;
  } catch (err) {
    debug.warn("[Vega] Failed to publish the media server list:", err);
    if (!stillAccount(pubkey)) return;
    sayNotPublished(pubkey, "Your media servers are changed on this computer, but the new list could not be published, so your other apps do not know yet. Vega will try again when it next starts.");
  }
}

/**
 * The list is out: it is the new base, and the changes in it are done.
 *
 * Unless another app published a newer one while this one waited for its
 * signature. That one was made without the changes made here and replaces
 * this one, so they stay recorded and go out once more on top of it. A change
 * left recorded after it was published would do harm too: sent again at a
 * later start, it would undo what another app did since.
 */
async function takeIn(pubkey: string, base: ListSnapshot, published: ListSnapshot | null, revision: number, why: "start" | "change" | "retry"): Promise<void> {
  const toasts = useToastStore.getState();
  if (!published) {
    if (why === "retry" && stillAccount(pubkey)) toasts.addToast("Couldn't publish your media servers: you are not signed in with a key that can sign.", "error", { key: FAILED });
    return;
  }
  if (stillAccount(pubkey) && Date.now() / 1000 - published.createdAt > SIGNED_LONG_AGO_S) await askRelays(pubkey);
  if (!hasServerChanges(loadChanges(pubkey))) return; // a later publish took them along, or the account was removed
  const newest = loadBase(pubkey)?.createdAt ?? 0;
  if (newest > base.createdAt && newest > published.createdAt) {
    if (stillAccount(pubkey)) schedulePublish(pubkey);
    return;
  }
  if ((revisions.get(pubkey) ?? 0) === revision) saveChanges(pubkey, noServerChanges());
  saveBase(pubkey, published);
  if (!stillAccount(pubkey)) return;
  show(pubkey);
  toasts.removeByKey(FAILED);
  if (why === "retry") toasts.addToast("Media servers published.", "success");
}

// One publish for changes made in quick succession.
let publishTimer: ReturnType<typeof setTimeout> | null = null;
function schedulePublish(pubkey: string): void {
  if (publishTimer) clearTimeout(publishTimer);
  publishTimer = setTimeout(() => { publishTimer = null; publishInTurn(pubkey, "change"); }, 1000);
}

/** Read the list, then send out what an earlier session could not. Settles with the reading. */
async function readList(pubkey: string): Promise<ListResult | null> {
  const reading = askRelays(pubkey);
  reads.set(pubkey, { at: Date.now(), done: reading.then(() => {}) });
  const answer = await reading;
  publishInTurn(pubkey, "start");
  return answer;
}

/** Whether every relay asked has answered. If not, the one that did not may hold the list, or a newer one. */
const everyoneAnswered = (answer: ListResult | null) => answer !== null && answer.status !== "unknown" && !("partly" in answer);

let askAgainTimer: ReturnType<typeof setTimeout> | null = null;
async function readUntilKnown(pubkey: string, tries = 0): Promise<void> {
  const answer = await readList(pubkey);
  if (everyoneAnswered(answer) || tries >= ASK_AGAIN_MS.length || !stillAccount(pubkey)) return;
  if (askAgainTimer) clearTimeout(askAgainTimer);
  askAgainTimer = setTimeout(() => { askAgainTimer = null; if (stillAccount(pubkey)) void readUntilKnown(pubkey, tries + 1); }, ASK_AGAIN_MS[tries]);
}

export const useMediaServersStore = create<MediaServersState>((set) => {
  setState = set;
  return {
    servers: [],
    builtInToo: false,
    listOutcome: "pending",
    unconfirmed: "no",
    listFor: null,

    accountChanged: (pubkey) => {
      if (!pubkey) { set({ servers: [], builtInToo: false, listOutcome: "pending", unconfirmed: "no", listFor: null }); return; }
      const base = loadBase(pubkey);
      set({ listOutcome: base && !isUnconfirmed(base) ? "answered" : "pending" });
      show(pubkey);
      void readUntilKnown(pubkey);
    },

    loadServers: async (pubkey) => { await readList(pubkey); },

    changeServers: (change) => {
      const pubkey = currentAccount();
      if (!pubkey) return;
      saveChanges(pubkey, recordServerChange(loadChanges(pubkey), change));
      revisions.set(pubkey, (revisions.get(pubkey) ?? 0) + 1);
      show(pubkey);
      schedulePublish(pubkey);
    },

    setBuiltInToo: (allowed) => {
      const pubkey = currentAccount();
      if (!pubkey) return;
      // Off is the absence of the key: taking one out works with storage full, and a permission that came back at the next start would be the wrong way to fail.
      if (allowed) write(builtInKey(pubkey), "true"); else erase(builtInKey(pubkey));
      show(pubkey);
    },

    checkList: async () => {
      const pubkey = currentAccount();
      if (!pubkey) return;
      await readList(pubkey); // the last answer can be hours old
      const question = stillAccount(pubkey) ? questionFor(pubkey) : null;
      if (question) useListQuestionStore.getState().open(question);
    },

    forgetAccount: (pubkey) => {
      for (const key of [baseKey(pubkey), changesKey(pubkey), builtInKey(pubkey)]) erase(key);
      partlyAnswered.delete(pubkey);
      saidNone.delete(pubkey);
      answers.delete(pubkey);
      reads.delete(pubkey);
      turns.delete(pubkey); // signed in again, it must not wait behind a signer that never answered
    },
  };
});

/**
 * The account's own servers for a file attached now, in the order to try
 * them. Someone who has servers of their own does not expect a file at a
 * service they never chose, so "has none" has to be known before the built-in
 * services are used: the list is waited for, read again when the last read is
 * more than a minute old, and when no relay at all has ever answered this
 * rejects, and nothing is uploaded. One relay that never
 * answers does not stop an upload when another said there is no list, or
 * everyone with a silent relay in their list could not post a picture.
 *
 * While the list is a saved one still to be reviewed (`isUnconfirmed`), no
 * destination is chosen at all, the built-in service included.
 */
export async function serversForUpload(pubkey: string | null): Promise<MediaServer[]> {
  if (!pubkey) return []; // signed out: nobody's list to ask for
  const held = () => isUnconfirmed(loadBase(pubkey));
  const known = () => serversOf(pubkey).length > 0 || loadBase(pubkey) !== null || saidNone.has(pubkey) || partlyAnswered.has(pubkey);
  const { loadServers } = useMediaServersStore.getState();
  const last = reads.get(pubkey);
  const recent = last !== undefined && Date.now() - last.at < READ_GOOD_FOR_MS;
  await (recent ? last.done : loadServers(pubkey));
  if (recent && (!known() || held())) await loadServers(pubkey); // that one got no answer, or no list; perhaps a relay is up by now
  if (held()) {
    const question = stillAccount(pubkey) ? questionFor(pubkey) : null;
    if (!question) throw new Error(NO_ANSWER);
    askAboutList(question, "Check your media servers, then attach the file again.", FAILED);
    throw new Error("Nothing was uploaded: Vega needs you to check your media servers first.");
  }
  if (known() || builtInAllowed(pubkey)) return serversOf(pubkey);
  throw new Error(NO_ANSWER);
}

// An upload can wait minutes for a server or a signer, and the settings can
// change meanwhile. These two are asked again before each server is tried.

/** Whether this server is still on the account's list. */
export const stillListed = (pubkey: string, server: MediaServer): boolean =>
  serversOf(pubkey).some((s) => s.url === server.url);

/** Whether the built-in service may have a file: allowed in Settings, or the account has no server. `hadOwn`: it had one when the upload began, so a server removed meanwhile is no permission. */
export const builtInMayTake = (pubkey: string | null, hadOwn: boolean): boolean =>
  pubkey === null || builtInAllowed(pubkey) || (!hadOwn && serversOf(pubkey).length === 0);
