import { create } from "zustand";
import { NDKPrivateKeySigner, NDKNip46Signer, type NDKUserProfile } from "@nostr-dev-kit/ndk";
import { getNDK, publishContactList, fetchContactList, publishProfile, fetchProfileFromEachRelay, type ProfileFields, type ProfileRead } from "../lib/nostr";
import { primeProfileCache } from "../hooks/useProfile";
import {
  contactPubkeys,
  newerContactList,
  nextContactTags,
  parseStoredBase,
  type ContactListResult,
  type ContactListSnapshot,
} from "../lib/contacts";
import {
  acceptSecretEchoAsAck,
  explainBunkerConnectError,
  forgetPendingClientKey,
  loginWithTimeout,
  pendingClientKeyFor,
  reconnectWithTimeout,
  rememberPendingClientKey,
} from "../lib/nostr/nip46";
import { authenticatedRelayUrls, rechallengeRelays, setOwnDMRelayUrls } from "../lib/nostr/relayAuth";
import { clearDecryptedDMCache } from "../lib/nostr/dms";
import { useToastStore } from "./toast";
import { explainPublicKeyError, explainSecretKeyError } from "../lib/loginErrors";
import { nip19 } from "@nostr-dev-kit/ndk";
import { invoke } from "@tauri-apps/api/core";
import { useMuteStore } from "./mute";
import { useLightningStore } from "./lightning";
import { useUIStore } from "./ui";
import { useNotificationsStore } from "./notifications";
import { useFeedStore } from "./feed";
import { usePodcastStore } from "./podcast";
import { useBackupStore } from "./backup";
import { useMediaServersStore } from "./mediaServers";
import { askAboutList, forgetAsked, listReturned, useListQuestionStore, whatItHolds } from "./listQuestion";
import { confirmedByOwner, isUnconfirmed, standingOf, startedEmpty, surelyNone } from "../lib/lists";
import { endFirstRun } from "./firstRun";
import { startNotificationPoller, stopNotificationPoller } from "../lib/notificationPoller";
import { dbLoadProfile } from "../lib/db";
import { debug } from "../lib/debug";
import { copyText } from "../lib/clipboard";
import { setCurrentAccount } from "../lib/currentAccount";
import { shortNpub, clipText, ownName, olderProfile } from "../lib/utils";

/**
 * Bounce every relay currently holding an authenticated session.
 *
 * There is no "un-AUTH" in NIP-42 — the only way to stop a relay treating this
 * connection as the previous identity is to drop the connection. Called on any
 * change of who we are.
 */
function dropAuthenticatedSessions(): void {
  const instance = getNDK();
  rechallengeRelays(instance, authenticatedRelayUrls(instance));
  // Decrypted messages are cached by gift-wrap id, which says nothing about
  // whose messages they are — so they must not outlive the identity that could
  // read them. See #61.
  clearDecryptedDMCache();
  // The previous identity's published DM relays widened the AUTH scope; the new
  // identity must not inherit that. Repopulated on the next DM fetch. See #49.
  setOwnDMRelayUrls([]);
}

export interface SavedAccount {
  pubkey: string;
  npub: string;
  name?: string;
  picture?: string;
  loginType?: "nsec" | "pubkey" | "remote-signer";
  signerPayload?: string;
  /**
   * When the profile that `name` and `picture` came from was published.
   * What a relay sends is judged against it when nothing else is held, so a
   * relay that has not caught up cannot put an older name back.
   */
  profileAt?: number;
}

// In-memory signer cache — survives account switches within a session.
// Keyed by pubkey hex. NOT persisted to localStorage; rebuilt on next login.
// This means the keychain is only ever consulted at startup (restoreSession),
// not on every switch, eliminating the "read-only after switch" class of bugs.
const _signerCache = new Map<string, NDKPrivateKeySigner>();

/** Accounts whose key the keychain refused in this session: known not to be stored. */
const _unsaved = new Set<string>();

export interface SecretKey {
  nsec: string;
  /**
   * Whether the key is in the keychain. `false`: it is only in this session's
   * memory and gone when Vega closes. `null`: the keychain could not be read
   * (locked, or no secret service), so it cannot be told.
   */
  stored: boolean | null;
}

/**
 * The secret key of an account that holds one on this computer.
 *
 * From the keychain when it is there. When it is not (the write failed, or
 * there is no secret service, which on Linux is an ordinary setup) the signer
 * of this session still has it. Reading the keychain alone left such an
 * account with no key row in Settings and nothing to copy before removing it,
 * exactly when a copy is the only thing that can save the account.
 *
 * A keychain that could not be read is not a keychain without the key: a
 * locked one may well hold it. Only "no entry", or a write that failed in
 * this session, is `stored: false`.
 */
export async function readSecretKey(pubkey: string): Promise<SecretKey | null> {
  let readable = true;
  try {
    const nsec = await invoke<string | null>("load_nsec", { pubkey });
    if (nsec) return { nsec, stored: true };
  } catch { readable = false; }
  const held = _signerCache.get(pubkey);
  if (!held) return null;
  return { nsec: held.nsec, stored: readable || _unsaved.has(pubkey) ? false : null };
}

/** The toast that says a key could not be saved. One per account. */
const keychainToast = (pubkey: string) => `keychain:${pubkey}`;

/** Copy an account's secret key, or say there is none here to copy. The key never passes through a toast. */
export async function copySecretKey(pubkey: string, { quiet = false } = {}): Promise<boolean> {
  const key = await readSecretKey(pubkey);
  if (!key) {
    useToastStore.getState().addToast("No key for this account is on this computer.", "error");
    return false;
  }
  // `quiet`: the button that was pressed says it was copied (see "Toasts").
  if (!(await copyText(key.nsec, quiet ? undefined : "Secret key copied."))) return false;
  // Copied out once: the reminder to back it up has done its work.
  useBackupStore.getState().clearPending(pubkey);
  return true;
}
const _nip46SignerCache = new Map<string, NDKNip46Signer>();

/**
 * NDK rejects a failed NIP-46 `connect` with the raw `error` field, which is
 * `undefined` whenever the bunker replied without one — so an unguarded message
 * reads "undefined" to the user.
 */
function nip46RestoreError(err: unknown): string {
  // A signer's own words, of any length: they get a limit in a sentence of ours.
  const reason = clipText(err instanceof Error ? err.message : typeof err === "string" ? err : "", 140);
  return `Remote signer didn't reconnect${reason ? `: ${reason}` : ""} — you're read-only until it does.`;
}

/** Connections whose signer is asking its user. They share one notice, up until the last is done. */
const _awaitingApproval = new Set<symbol>();

/** Says that the signer is waiting for its user, for as long as it is. */
async function withApprovalNotice<T>(connect: (onApproval: () => void) => Promise<T>): Promise<T> {
  const key = "nip46-approval";
  const me = Symbol();
  try {
    return await connect(() => {
      _awaitingApproval.add(me);
      useToastStore.getState().addToast("Your signer is waiting for you to approve Vega.", "info", { sticky: true, key });
    });
  } finally {
    if (_awaitingApproval.delete(me) && _awaitingApproval.size === 0) useToastStore.getState().removeByKey(key);
  }
}

/**
 * Who stays when waits overlap. A reconnect or a bunker login waits for a
 * signer, over a minute when that signer asks a person, and whoever was asked
 * for last is who stays, not whichever wait ends last.
 *
 * Every request takes a place in the order when it is made. A switch, a sign-out
 * or a sign-in with a key is decided there and then: the account before is left.
 * A bunker login is decided only when its signer says yes, since one that fails
 * must leave everything else alone.
 *
 * A bunker login that ends behind a decided request is kept and goes no further
 * (`_decided`). A switch or a restore is over as soon as anything has been
 * decided since it began (`_decisions`), also for the same account: a login to
 * it that came through has the working signer, and the old one's failure must
 * not take that away.
 */
let _lastRequest = 0;
let _decided = 0;
let _decisions = 0;
/** Who the decided request was for: an account, or nobody after a sign-out. */
let _identityWanted: string | null = null;

function takePlace(): number {
  return ++_lastRequest;
}

/** Returns the count of decisions, this one included: while it stands, nothing has been decided since. */
function decide(place: number, pubkey: string | null): number {
  _identityWanted = pubkey;
  _decided = place;
  return ++_decisions;
}

/** A request decided as it is made. */
function askFor(pubkey: string | null): number {
  return decide(takePlace(), pubkey);
}

function loadSavedAccounts(): SavedAccount[] {
  try {
    return JSON.parse(localStorage.getItem("wrystr_accounts") ?? "[]");
  } catch {
    return [];
  }
}

function persistAccounts(accounts: SavedAccount[]) {
  localStorage.setItem("wrystr_accounts", JSON.stringify(accounts));
}

function upsertAccount(accounts: SavedAccount[], entry: SavedAccount): SavedAccount[] {
  const idx = accounts.findIndex((a) => a.pubkey === entry.pubkey);
  if (idx === -1) return [...accounts, entry];
  return accounts.map((a, i) => (i === idx ? { ...a, ...entry } : a));
}

export type FollowsStatus = "idle" | "loading" | "loaded" | "unknown";

/**
 * How a follow or unfollow ended.
 * - "done": the list on the relays now says so (or already did).
 * - "failed": nothing was changed, and a toast has said why.
 * - "dropped": it was never tried, because the account changed or there is
 *   no key to sign with. Nothing is said: it was the other account's.
 *
 * Callers must go by this and not by looking at `follows` afterwards. After
 * a failed publish the list is put back to what the relays hold, and that
 * may already contain the person: it would read as a follow that worked.
 */
export type FollowOutcome = "done" | "failed" | "dropped";

// The newest contact list known for the active account in this session, either
// fetched from a relay or published by us. It is the only thing a follow or
// unfollow may be applied to. Keyed by pubkey so one account's list can never
// become the base for another's after an account switch.
let _contactBase: { pubkey: string; list: ContactListSnapshot } | null = null;
// Which account `follows` currently describes.
let _followsOwner: string | null = null;
// The account whose relays have confirmed, in this session, that it has no
// contact list at all. Only then may a first follow start a new one.
let _noListConfirmedFor: string | null = null;
// Follow and unfollow run one at a time. Two changes built from the same list
// and published one after the other would each drop the other's edit.
let _followChain: Promise<void> = Promise.resolve();
let _followsRetryTimer: ReturnType<typeof setTimeout> | null = null;
let _followsRetryCount = 0;
/** Automatic retries after the relays could not tell us; "Try again" restarts the ladder. */
const FOLLOWS_RETRY_DELAYS_MS = [4000, 10000, 30000];

// The last contact list this device saw for each account, kept across restarts.
// It makes the list available at once on startup, and it is the reason a relay
// outage cannot shrink it: if the relays return nothing, or cannot tell, the
// app still knows what the list was and builds on that.
const CONTACT_LIST_CACHE_PREFIX = "wrystr_contact_list_";

function loadCachedContactList(pubkey: string): ContactListSnapshot | null {
  try {
    return parseStoredBase(localStorage.getItem(CONTACT_LIST_CACHE_PREFIX + pubkey));
  } catch {
    return null;
  }
}

function saveCachedContactList(pubkey: string, list: ContactListSnapshot): void {
  try {
    localStorage.setItem(CONTACT_LIST_CACHE_PREFIX + pubkey, JSON.stringify(list));
  } catch {
    // Storage full or unavailable: the cache is a safety net, never a requirement.
  }
}

// The same for the account's own profile: asked again a few times when the
// relays could not say.
let _profileRetryTimer: ReturnType<typeof setTimeout> | null = null;
let _profileRetryCount = 0;
/** Set by the timer for the read it starts: that one goes on with the count, any other starts it again. */
let _profileRetrying = false;
const PROFILE_RETRY_DELAYS_MS = [4000, 10000, 30000];

function clearProfileRetry(): void {
  if (_profileRetryTimer) clearTimeout(_profileRetryTimer);
  _profileRetryTimer = null;
}

function clearFollowsRetry(): void {
  if (_followsRetryTimer) clearTimeout(_followsRetryTimer);
  _followsRetryTimer = null;
}

/**
 * Offer the review of the saved follow list after a follow or unfollow. The
 * list on screen is put back, and the change is made again after the answer.
 */
function askWhoseFollows(me: string, base: ContactListSnapshot, change: { add: string } | { remove: string }, read: ContactListResult): void {
  const people = contactPubkeys(base.tags);
  const again = () => {
    void changeFollow(change).then((outcome) => {
      if (outcome === "done" && useUserStore.getState().pubkey === me) useToastStore.getState().addToast("Follow list updated.", "success");
    });
  };
  askAboutList({
    list: "follows", account: me, mayStartEmpty: surelyNone(read), silent: read.status === "none" ? read.down : undefined, people,
    holds: whatItHolds(base, ["p"], [[people.length, "person", "people"]]),
    notNow: "nothing is changed or published.",
    stands: () => _contactBase?.pubkey === me && isUnconfirmed(_contactBase.list),
    use: () => {
      const list = confirmedByOwner(base);
      _contactBase = { pubkey: me, list };
      saveCachedContactList(me, list);
      again();
    },
    startEmpty: () => {
      useUserStore.getState().adoptEmptyContactList(me);
      again();
    },
  }, "Nothing was changed: Vega needs you to check your follow list first.", "publish:follows");
}

/** Forget everything about the previous account's contact list. */
function forgetContactList(): void {
  clearFollowsRetry();
  _followsRetryCount = 0;
  _contactBase = null;
  _followsOwner = null;
  _noListConfirmedFor = null;
}

/**
 * Point the follow state at `pubkey`, starting from what this device remembers
 * about that account and nothing else. Whatever was on screen belonged to the
 * previous account and is dropped here, before any relay is asked.
 */
function beginFollowsFor(pubkey: string): void {
  _followsOwner = pubkey;
  _followsRetryCount = 0;
  _noListConfirmedFor = null;
  const cached = loadCachedContactList(pubkey);
  _contactBase = cached ? { pubkey, list: cached } : null;
  useUserStore.setState(
    cached
      ? { follows: contactPubkeys(cached.tags), followsStatus: "loaded" }
      : { follows: [], followsStatus: "loading" },
  );
}

/**
 * The profile to show on becoming `pubkey`: the one on screen when it is
 * already this account's, otherwise none yet.
 *
 * Every `set` that changes who is signed in carries this. The profile used
 * to be left as it was until the new account's fetch came back, so for those
 * seconds one account was shown under another's name and picture, and it was
 * only ever cleared because a fetch that found nothing blanked it. That
 * blanking is gone (see `fetchOwnProfile`), so the clearing is done here,
 * where it belongs.
 */
function profileOnBecoming(pubkey: string): NDKUserProfile | null {
  const now = useUserStore.getState();
  // A try waiting for the last account's profile is cleared by the read the
  // new one starts, and fires for nobody if there is none.
  return now.pubkey === pubkey ? now.profile : null;
}

/**
 * Give the saved account a name or a picture from the copy on this computer,
 * where it has none. Never the other way: that copy may be old, so it does
 * not replace or take away what the saved account already has.
 */
function fillSavedAccount(pubkey: string, stored: NDKUserProfile): void {
  const { accounts } = useUserStore.getState();
  const saved = accounts.find((a) => a.pubkey === pubkey);
  if (!saved) return;
  // A copy older than the profile the saved name came from has nothing to add.
  if (saved.profileAt !== undefined && (stored.created_at ?? 0) < saved.profileAt) return;
  const name = saved.name || ownName(stored) || undefined;
  const picture = saved.picture || (typeof stored.picture === "string" && stored.picture ? stored.picture : undefined);
  if (name === saved.name && picture === saved.picture) return;
  const next = upsertAccount(accounts, { ...saved, name, picture });
  useUserStore.setState({ accounts: next });
  try {
    persistAccounts(next);
  } catch { /* shown for this session all the same */ }
}

/**
 * Take `profile` as `pubkey`'s: the name and picture kept with the saved
 * account, and the profile on screen if that account is the one signed in.
 *
 * The saved account is found by its key, so a profile that arrives after an
 * account switch still lands on the right one and never on the current one.
 */
function showOwnProfile(pubkey: string, profile: NDKUserProfile): void {
  const { accounts, pubkey: active } = useUserStore.getState();
  // On screen first: writing the saved accounts to storage can fail (it is
  // full), and that must not keep a profile the relays hold off the screen.
  if (active === pubkey) useUserStore.setState({ profile });
  const saved = accounts.find((a) => a.pubkey === pubkey);
  if (!saved) return;
  const picture = typeof profile.picture === "string" && profile.picture ? profile.picture : undefined;
  const profileAt = typeof profile.created_at === "number" ? profile.created_at : undefined;
  const next = upsertAccount(accounts, { ...saved, name: ownName(profile) ?? undefined, picture, profileAt });
  useUserStore.setState({ accounts: next });
  try {
    persistAccounts(next);
  } catch (err) {
    debug.warn("Could not save the account's name and picture for the next launch:", err);
  }
}

interface UserState {
  pubkey: string | null;
  npub: string | null;
  profile: any | null;
  /** What the last read of the own profile from the relays said; "pending" until one has. */
  ownProfileRead: "pending" | "found" | "none" | "unknown";
  follows: string[];
  /**
   * Whether `follows` reflects a contact list that actually loaded. An empty
   * `follows` means "follows nobody" only when this is "loaded"; "unknown"
   * means the relays did not all answer and none returned a list.
   */
  followsStatus: FollowsStatus;
  loggedIn: boolean;
  loginError: string | null;
  accounts: SavedAccount[];
  /** The saved session is being restored at startup: who is signed in is not known yet. */
  restoring: boolean;

  loginWithNsec: (nsec: string) => Promise<void>;
  loginWithPubkey: (pubkey: string) => Promise<void>;
  loginWithRemoteSigner: (bunkerUri: string) => Promise<void>;
  logout: () => void;
  restoreSession: () => Promise<void>;
  switchAccount: (pubkey: string) => Promise<void>;
  removeAccount: (pubkey: string) => void;
  fetchOwnProfile: () => Promise<void>;
  /**
   * Publish `pubkey`'s profile and show it here. Rejects when no relay took
   * it, or when `pubkey` is not the account signed in, with the profile on
   * screen unchanged. Once a relay has it, it does not reject.
   */
  saveProfile: (fields: ProfileFields, pubkey: string) => Promise<void>;
  fetchFollows: () => Promise<void>;
  /**
   * A key made in this session follows nobody, and no relay has to say so: it
   * did not exist a moment ago. Holds the empty list as the base, so the first
   * Follow publishes a list of one whatever the relays answer, and remembers
   * it on this computer. Only for a key generated here, never for one typed in.
   */
  adoptEmptyContactList: (pubkey: string) => void;
  /** Follow, and say how it ended: see `FollowOutcome`. A failure has already been reported in a toast. */
  follow: (pubkey: string) => Promise<FollowOutcome>;
  unfollow: (pubkey: string) => Promise<FollowOutcome>;
}

/** Returns true iff the active account can sign events (has a signer attached). */
export function useCanSign(): boolean {
  return useUserStore((s) => {
    if (!s.loggedIn || !s.pubkey) return false;
    const account = s.accounts.find((a) => a.pubkey === s.pubkey);
    return account?.loginType !== "pubkey";
  });
}


/** What `restoreSession` does: sign in with what this computer saved, if anything. */
async function restoreSavedSession(set: (next: Partial<UserState>) => void, get: () => UserState): Promise<void> {
  const decision = _decisions;
  // Pre-populate signer cache for ALL nsec accounts so switchAccount
  // always hits the fast path (no keychain round-trip on every switch).
  const accounts = get().accounts;
  for (const acct of accounts) {
    if (acct.loginType !== "nsec" || _signerCache.has(acct.pubkey)) continue;
    try {
      const nsec = await invoke<string | null>("load_nsec", { pubkey: acct.pubkey });
      if (nsec) {
        let privkey: string;
        if (nsec.startsWith("nsec1")) {
          const decoded = nip19.decode(nsec);
          privkey = decoded.data as string;
        } else {
          privkey = nsec;
        }
        _signerCache.set(acct.pubkey, new NDKPrivateKeySigner(privkey));
      }
    } catch (err) {
      debug.warn(`Failed to load nsec for ${acct.npub} from keychain:`, err);
    }
  }

  // Restore NIP-46 signers from saved payloads
  for (const acct of accounts) {
    if (acct.loginType !== "remote-signer" || !acct.signerPayload || _nip46SignerCache.has(acct.pubkey)) continue;
    try {
      const signer = await NDKNip46Signer.fromPayload(acct.signerPayload, getNDK());
      // fromPayload restores the bunker:// secret, so the reconnect below
      // re-sends it and bunkers that echo it back need the same normalization
      // fresh login gets. Without this, restart is permanently read-only (#47).
      acceptSecretEchoAsAck(signer);
      _nip46SignerCache.set(acct.pubkey, signer);
    } catch (err) {
      debug.warn(`Failed to restore NIP-46 session for ${acct.npub}:`, err);
    }
  }

  // Signed in, or out, while the keychain was being read.
  if (decision !== _decisions) return;

  // Now restore the active account
  const savedPubkey = localStorage.getItem("wrystr_pubkey");
  const savedLoginType = localStorage.getItem("wrystr_login_type");
  if (!savedPubkey) return;

  if (savedLoginType === "pubkey") {
    await get().loginWithPubkey(savedPubkey);
    return;
  }

  if (savedLoginType === "remote-signer") {
    const cachedSigner = _nip46SignerCache.get(savedPubkey);
    if (cachedSigner) {
      try {
        await withApprovalNotice((onApproval) => reconnectWithTimeout(cachedSigner, { onApproval }));
        if (decision !== _decisions) return;
        getNDK().signer = cachedSigner;
        const npub = nip19.npubEncode(savedPubkey);
        set({ pubkey: savedPubkey, npub, profile: profileOnBecoming(savedPubkey), loggedIn: true, loginError: null });
        localStorage.setItem("wrystr_pubkey", savedPubkey);
        localStorage.setItem("wrystr_login_type", "remote-signer");
        useLightningStore.getState().loadNwcForAccount(savedPubkey);
        get().fetchOwnProfile();
        get().fetchFollows();
        useMuteStore.getState().fetchMuteList(savedPubkey);
        useNotificationsStore.getState().fetchNotifications(savedPubkey);
        startNotificationPoller(savedPubkey);
      usePodcastStore.getState().setActiveAccount(savedPubkey);
      usePodcastStore.getState().hydrateSubscriptions(savedPubkey);
      } catch (err) {
        // Stay on the account but read-only rather than silently looking
        // logged out — and say why, so the user isn't left guessing at a
        // sidebar that quietly dropped half its items (#47).
        debug.warn("Failed to restore NIP-46 session:", err);
        if (decision !== _decisions) return;
        const npub = nip19.npubEncode(savedPubkey);
        // Read-only from here.
        getNDK().signer = undefined;
        dropAuthenticatedSessions();
        set({ pubkey: savedPubkey, npub, profile: profileOnBecoming(savedPubkey), loggedIn: false, loginError: nip46RestoreError(err) });
        useToastStore.getState().addToast(nip46RestoreError(err), "warning", 8000);
        // Read-only, but this account all the same: its podcasts, not the signed-out list.
        usePodcastStore.getState().setActiveAccount(savedPubkey);
      }
    }
    return;
  }

  if (savedLoginType === "nsec") {
    const cachedSigner = _signerCache.get(savedPubkey);
    if (cachedSigner) {
      getNDK().signer = cachedSigner;
      const npub = nip19.npubEncode(savedPubkey);
      set({ pubkey: savedPubkey, npub, profile: profileOnBecoming(savedPubkey), loggedIn: true, loginError: null });
      localStorage.setItem("wrystr_pubkey", savedPubkey);
      localStorage.setItem("wrystr_login_type", "nsec");
      useLightningStore.getState().loadNwcForAccount(savedPubkey);
      get().fetchOwnProfile();
      get().fetchFollows();
      useMuteStore.getState().fetchMuteList(savedPubkey);
      useNotificationsStore.getState().fetchNotifications(savedPubkey);
      startNotificationPoller(savedPubkey);
      usePodcastStore.getState().setActiveAccount(savedPubkey);
      usePodcastStore.getState().hydrateSubscriptions(savedPubkey);
    }
    // No keychain entry → stay logged out, user re-enters nsec once.
  }
}

export const useUserStore = create<UserState>((set, get) => ({
  pubkey: null,
  npub: null,
  profile: null,
  ownProfileRead: "pending",
  follows: [],
  followsStatus: "idle",
  loggedIn: false,
  loginError: null,
  accounts: loadSavedAccounts(),
  restoring: false,

  loginWithNsec: async (nsecInput: string) => {
    try {
      set({ loginError: null });

      let privkey: string;

      // Handle both nsec and raw hex
      if (nsecInput.startsWith("nsec1")) {
        const decoded = nip19.decode(nsecInput);
        if (decoded.type !== "nsec") {
          throw new Error("Invalid nsec key");
        }
        privkey = decoded.data as string;
      } else {
        privkey = nsecInput;
      }

      const signer = new NDKPrivateKeySigner(privkey);
      const ndk = getNDK();
      askFor(signer.pubkey);
      ndk.signer = signer;

      const user = await signer.user();
      const pubkey = user.pubkey;
      const npub = nip19.npubEncode(pubkey);
      // Another account was signed in until now: the relays it signed in to
      // must not go on serving this one under its name. See `switchAccount`.
      if (get().pubkey !== pubkey) dropAuthenticatedSessions();

      // Cache signer in memory so switchAccount can reuse it without keychain
      _signerCache.set(pubkey, signer);

      // Update accounts list
      const accounts = upsertAccount(get().accounts, { pubkey, npub, loginType: "nsec" });
      persistAccounts(accounts);

      set({ pubkey, npub, profile: profileOnBecoming(pubkey), loggedIn: true, loginError: null, accounts });

      // Persist active session
      localStorage.setItem("wrystr_pubkey", pubkey);
      localStorage.setItem("wrystr_login_type", "nsec");

      // Store nsec in OS keychain. If that fails the key lives only in this
      // session: the next launch finds no keychain entry and the user is
      // signed out. For someone who created the account here and chose to
      // back up later, that would be the end of the account, so it must be
      // said out loud, not left in a development-only log.
      invoke<void>("store_nsec", { pubkey, nsec: nsecInput }).then(() => {
        // Saved after all (signed in again once the keychain was back): a
        // warning from an earlier try is no longer true.
        _unsaved.delete(pubkey);
        useToastStore.getState().removeByKey(keychainToast(pubkey));
      }, (err) => {
        debug.warn("Failed to store nsec in OS keychain:", err);
        _unsaved.add(pubkey);
        // It stays until dismissed, and copies the key itself. It used to go
        // away after twenty seconds, read or not, and send the user to
        // Settings, which read only the keychain: the key row was not there.
        // Settings now falls back to this session (`readSecretKey`), so the
        // key can still be copied after this is closed. It names the account
        // because it outlives an account switch.
        useToastStore.getState().addToast(
          `Vega couldn't save the secret key for ${shortNpub(pubkey)} to this computer's keychain. That account will be signed out when Vega closes, and without the key there is no way back in. Copy it now, or from Settings before Vega closes, and keep it somewhere safe.`,
          "error",
          {
            sticky: true,
            key: keychainToast(pubkey),
            // Kept open: a copy that failed must be possible to try again.
            // The key is read when the button is pressed, not held by the
            // toast: once the account is removed there is nothing to copy.
            action: { label: "Copy key", keepOpen: true, run: () => void copySecretKey(pubkey) },
          },
        );
      });

      // Load per-account NWC wallet
      useLightningStore.getState().loadNwcForAccount(pubkey);

      // Fetch profile, follows, mute list, and notifications
      get().fetchOwnProfile();
      get().fetchFollows();
      useMuteStore.getState().fetchMuteList(pubkey);
      useNotificationsStore.getState().fetchNotifications(pubkey);
      startNotificationPoller(pubkey);
      usePodcastStore.getState().setActiveAccount(pubkey);
      usePodcastStore.getState().hydrateSubscriptions(pubkey);

      // Navigate to feed and refresh so the new account's content loads
      useUIStore.getState().setView("feed");
      useFeedStore.getState().loadFeed();
    } catch (err) {
      debug.warn("Secret key login failed:", err);
      set({ loginError: explainSecretKeyError(nsecInput) });
    }
  },

  loginWithPubkey: async (pubkeyInput: string) => {
    try {
      set({ loginError: null });

      let pubkey: string;

      if (pubkeyInput.startsWith("npub1")) {
        const decoded = nip19.decode(pubkeyInput);
        if (decoded.type !== "npub") {
          throw new Error("Invalid npub");
        }
        pubkey = decoded.data as string;
      } else {
        pubkey = pubkeyInput;
      }

      const npub = nip19.npubEncode(pubkey);

      // A read-only account has no key, and must not go on with the last
      // one's. Added from the account menu while signed in with a key, that
      // key stayed in place: the screen said B, read-only, and whatever asked
      // only "is there a signer" (the podcast list, the mute and bookmark
      // lists) published as A. The relays A had signed in to went on serving
      // B as A, too. See `switchAccount`.
      askFor(pubkey);
      getNDK().signer = undefined;
      dropAuthenticatedSessions();

      // Update accounts list
      const accounts = upsertAccount(get().accounts, { pubkey, npub, loginType: "pubkey" });
      persistAccounts(accounts);

      set({ pubkey, npub, profile: profileOnBecoming(pubkey), loggedIn: true, loginError: null, accounts });

      localStorage.setItem("wrystr_pubkey", pubkey);
      localStorage.setItem("wrystr_login_type", "pubkey");

      // Load per-account NWC wallet
      useLightningStore.getState().loadNwcForAccount(pubkey);

      get().fetchOwnProfile();
      get().fetchFollows();
      useMuteStore.getState().fetchMuteList(pubkey);
      useNotificationsStore.getState().fetchNotifications(pubkey);
      startNotificationPoller(pubkey);
      usePodcastStore.getState().setActiveAccount(pubkey);
      usePodcastStore.getState().hydrateSubscriptions(pubkey);

      useUIStore.getState().setView("feed");
      useFeedStore.getState().loadFeed();
    } catch (err) {
      debug.warn("Public key login failed:", err);
      set({ loginError: explainPublicKeyError(pubkeyInput) });
    }
  },

  loginWithRemoteSigner: async (bunkerUri: string) => {
    const place = takePlace();
    try {
      set({ loginError: null });

      const ndk = getNDK();
      const uri = bunkerUri.trim();
      const signer = NDKNip46Signer.bunker(ndk, uri, pendingClientKeyFor(uri));
      rememberPendingClientKey(uri, signer.localSigner.privateKey);
      acceptSecretEchoAsAck(signer);

      const user = await withApprovalNotice((onApproval) => loginWithTimeout(signer, { onApproval }));
      const pubkey = user.pubkey;
      const npub = nip19.npubEncode(pubkey);

      _nip46SignerCache.set(pubkey, signer);

      // The client key now lives in the account's signerPayload; drop the scratch copy.
      forgetPendingClientKey();

      const signerPayload = signer.toPayload();
      const accounts = upsertAccount(get().accounts, { pubkey, npub, loginType: "remote-signer", signerPayload });
      persistAccounts(accounts);

      // Approved after the user went on to another account, or signed out. They
      // stay where they are, but the approval is kept: the link has been used
      // up, and a dropped login would need a new one.
      if (place < _decided && _identityWanted !== pubkey) {
        set({ accounts });
        useToastStore.getState().addToast(`${shortNpub(pubkey)} is added. Switch to it from the account menu.`, "success");
        return;
      }

      decide(Math.max(place, _decided), pubkey);
      ndk.signer = signer;
      // As for a key: not under the last account's name on its relays.
      if (get().pubkey !== pubkey) dropAuthenticatedSessions();

      set({ pubkey, npub, profile: profileOnBecoming(pubkey), loggedIn: true, loginError: null, accounts });

      localStorage.setItem("wrystr_pubkey", pubkey);
      localStorage.setItem("wrystr_login_type", "remote-signer");

      useLightningStore.getState().loadNwcForAccount(pubkey);
      get().fetchOwnProfile();
      get().fetchFollows();
      useMuteStore.getState().fetchMuteList(pubkey);
      useNotificationsStore.getState().fetchNotifications(pubkey);
      startNotificationPoller(pubkey);
      usePodcastStore.getState().setActiveAccount(pubkey);
      usePodcastStore.getState().hydrateSubscriptions(pubkey);

      useUIStore.getState().setView("feed");
      useFeedStore.getState().loadFeed();
    } catch (err) {
      // NDK rejects the connect promise with the raw `error` field, which is
      // undefined whenever the bunker replied without one — don't print
      // "undefined", and don't pass the bunker's own wording straight through
      // when we can say something the user can act on. See
      // explainBunkerConnectError.
      // Not once the user has gone on to something else: it was not about that.
      if (place === _lastRequest) set({ loginError: explainBunkerConnectError(err) });
    }
  },

  logout: () => {
    askFor(null);
    stopNotificationPoller();
    const ndk = getNDK();
    ndk.signer = undefined;
    // See switchAccount: an authenticated relay session outlives the signer.
    dropAuthenticatedSessions();
    // Don't delete the keychain entry — keep the account available for instant switch-back.
    localStorage.removeItem("wrystr_pubkey");
    localStorage.removeItem("wrystr_login_type");
    forgetContactList();
    set({ pubkey: null, npub: null, profile: null, ownProfileRead: "pending", follows: [], followsStatus: "idle", loggedIn: false, loginError: null });
    // Signed out: what is subscribed to from here on is not that account's.
    // It went into its list all the same, and was published under its name
    // at the next sign-in.
    usePodcastStore.getState().setActiveAccount(null);
  },

  restoreSession: async () => {
    set({ restoring: true });
    try {
      await restoreSavedSession(set, get);
    } finally {
      set({ restoring: false });
    }
  },

  switchAccount: async (pubkey: string) => {
    const decision = askFor(pubkey);
    // Clear signer immediately — no window where old account could sign
    getNDK().signer = undefined;
    // Clearing the signer is not enough once NIP-42 is in play. AUTH binds an
    // identity to the *connection*, not to a signature we are about to make, so
    // a relay that authenticated us as the previous account keeps serving this
    // one under that identity — invisibly, and on a relay with
    // `restrictReadToInvolvedPubkey` the new account's inbox just reads empty.
    dropAuthenticatedSessions();

    // Fast path: NIP-46 cached signer
    const cachedNip46 = _nip46SignerCache.get(pubkey);
    if (cachedNip46) {
      try {
        await withApprovalNotice((onApproval) => reconnectWithTimeout(cachedNip46, { onApproval }));
        if (decision !== _decisions) return;
        getNDK().signer = cachedNip46;
        const account = get().accounts.find((a) => a.pubkey === pubkey);
        const npub = account?.npub ?? nip19.npubEncode(pubkey);
        set({ pubkey, npub, profile: profileOnBecoming(pubkey), loggedIn: true, loginError: null });
        localStorage.setItem("wrystr_pubkey", pubkey);
        localStorage.setItem("wrystr_login_type", "remote-signer");
        useLightningStore.getState().loadNwcForAccount(pubkey);
        get().fetchOwnProfile();
        get().fetchFollows();
        useMuteStore.getState().fetchMuteList(pubkey);
        startNotificationPoller(pubkey);
      usePodcastStore.getState().setActiveAccount(pubkey);
      usePodcastStore.getState().hydrateSubscriptions(pubkey);
        useUIStore.getState().setView("feed");
        return;
      } catch (err) {
        debug.warn("NIP-46 signer reconnect failed during switch:", err);
        if (decision !== _decisions) return;
      }
    }

    // Fast path: reuse in-memory signer cached from the login that added this
    // account earlier in this session. Avoids a round-trip to the OS keychain
    // and eliminates the "becomes read-only after switch" failure class.
    const cachedSigner = _signerCache.get(pubkey);
    if (cachedSigner) {
      getNDK().signer = cachedSigner;
      const account = get().accounts.find((a) => a.pubkey === pubkey);
      const npub = account?.npub ?? nip19.npubEncode(pubkey);
      set({ pubkey, npub, profile: profileOnBecoming(pubkey), loggedIn: true, loginError: null });
      localStorage.setItem("wrystr_pubkey", pubkey);
      localStorage.setItem("wrystr_login_type", "nsec");
      useLightningStore.getState().loadNwcForAccount(pubkey);
      get().fetchOwnProfile();
      get().fetchFollows();
      useMuteStore.getState().fetchMuteList(pubkey);
      startNotificationPoller(pubkey);
      usePodcastStore.getState().setActiveAccount(pubkey);
      usePodcastStore.getState().hydrateSubscriptions(pubkey);
      useUIStore.getState().setView("feed");
      return;
    }

    // Slow path: cache miss — try OS keychain
    let succeeded = false;
    try {
      const nsec = await invoke<string | null>("load_nsec", { pubkey });
      if (decision !== _decisions) return;
      if (nsec) {
        await get().loginWithNsec(nsec);
        succeeded = !!getNDK().signer;
      }
    } catch (err) {
      debug.warn("Keychain load failed during account switch:", err);
      if (decision !== _decisions) return;
    }
    if (!succeeded) {
      const account = get().accounts.find((a) => a.pubkey === pubkey);
      if (account?.loginType === "pubkey") {
        // Deliberately read-only (npub) account — correct behavior
        await get().loginWithPubkey(pubkey);
      } else {
        // Either an nsec account whose keychain entry was lost, or a
        // remote-signer account whose bunker didn't answer. Update state to
        // reflect the target account (logged out) so the UI shows the correct
        // account with a login prompt, rather than staying stuck on the previous.
        //
        // Preserve the account's real login type: hardcoding "nsec" here sent
        // the *next* startup down the nsec branch, which has no bunker signer to
        // restore, so a single failed reconnect made the account permanently
        // read-only until it was re-added from a new bunker:// URI (#47).
        const loginType = account?.loginType ?? "nsec";
        const npub = account?.npub ?? nip19.npubEncode(pubkey);
        const failedReconnect = loginType === "remote-signer";
        // The key was let go of when the switch began, but the wait for a
        // signer or the keychain is long enough for another switch to have
        // put one in place. This account has none.
        getNDK().signer = undefined;
        dropAuthenticatedSessions();
        set({
          pubkey,
          npub,
          loggedIn: false,
          loginError: failedReconnect ? nip46RestoreError(null) : null,
          profile: null,
          ownProfileRead: "pending",
          follows: [],
          followsStatus: "idle",
        });
        localStorage.setItem("wrystr_pubkey", pubkey);
        localStorage.setItem("wrystr_login_type", loginType);
        if (failedReconnect) {
          useToastStore.getState().addToast(nip46RestoreError(null), "warning", 8000);
        }
        usePodcastStore.getState().setActiveAccount(pubkey);
      }
    }
    // Always land on feed to avoid stale UI from previous account's view
    useUIStore.getState().setView("feed");
  },

  removeAccount: (pubkey: string) => {
    try { localStorage.removeItem(CONTACT_LIST_CACHE_PREFIX + pubkey); } catch { /* nothing to remove */ }
    // No key here any more: nothing left to remind about.
    useBackupStore.getState().clearPending(pubkey);
    endFirstRun(pubkey);
    // Delete keychain entry (best-effort)
    invoke<void>("delete_nsec", { pubkey }).catch(() => {});
    // And the copies this session holds. "This deletes the secret key stored
    // on this computer" was not true until Vega closed: the signer stayed in
    // memory, and with it a way to read the key back (Settings, once the
    // same account was added again read-only) and to go on signing as it.
    _signerCache.delete(pubkey);
    _nip46SignerCache.delete(pubkey);
    _unsaved.delete(pubkey);
    useToastStore.getState().removeByKey(keychainToast(pubkey));
    usePodcastStore.getState().forgetAccount(pubkey);
    useMediaServersStore.getState().forgetAccount(pubkey);
    // And its wallet connection, which can spend money: it stayed in localStorage,
    // and the Settings page still said "connected" beside the words that the key was deleted.
    useLightningStore.getState().forgetAccount(pubkey, get().pubkey === pubkey);

    const accounts = get().accounts.filter((a) => a.pubkey !== pubkey);
    persistAccounts(accounts);
    set({ accounts });

    // If removing the active account, clear the session
    if (get().pubkey === pubkey) {
      const ndk = getNDK();
      askFor(null);
      ndk.signer = undefined;
      // See switchAccount: an authenticated relay session outlives the signer.
      dropAuthenticatedSessions();
      localStorage.removeItem("wrystr_pubkey");
      localStorage.removeItem("wrystr_login_type");
      forgetContactList();
      set({ pubkey: null, npub: null, profile: null, ownProfileRead: "pending", follows: [], followsStatus: "idle", loggedIn: false, loginError: null });
      usePodcastStore.getState().setActiveAccount(null);
    }
  },

  fetchOwnProfile: async () => {
    // Taken before anything is awaited: it is about this call and no other.
    const isRetry = _profileRetrying;
    _profileRetrying = false;
    const { pubkey } = get();
    if (!pubkey) return;

    // Instant: the copy on this computer, so the name and picture show at
    // once. On screen only: it is not known to be current, so it is not
    // written to the saved account, which holds what was last confirmed.
    if (!get().profile) {
      try {
        const stored = await dbLoadProfile(pubkey);
        const kept: unknown = stored ? JSON.parse(stored) : null;
        // Still this account, and still nothing shown for it: the read took
        // a moment, and an account switched to meanwhile must not get this
        // one's name and picture.
        if (kept && typeof kept === "object" && get().pubkey === pubkey && !get().profile) {
          set({ profile: kept });
          fillSavedAccount(pubkey, kept as NDKUserProfile);
        }
      } catch { /* cache miss is fine */ }
    }

    // What a relay sent, taken if it is news. Called as each relay answers,
    // and once more with the newest of them all.
    const take = (profile: NDKUserProfile) => {
      // For an account no longer on screen it is dropped: there is nothing
      // to judge its age against, and it is read again on the way back.
      if (get().pubkey !== pubkey) return;
      const shown = get().profile;
      // Said twice by the read: as its relay answered, and as the newest of all.
      if (shown === profile) return;
      // Older than what is shown: a relay that has not caught up, or a read
      // begun before a save. The save is the newer. With nothing shown (no
      // copy on this computer), older than what the saved account's name
      // came from.
      // The newer of the two: the copy on this computer can be older than
      // the profile the saved account's name came from, when its write failed.
      const lastConfirmed = get().accounts.find((a) => a.pubkey === pubkey)?.profileAt;
      const held = shown && (lastConfirmed === undefined || (shown.created_at ?? 0) >= lastConfirmed) ? shown : lastConfirmed === undefined ? null : { created_at: lastConfirmed };
      if (olderProfile(profile, held)) return;
      // On screen first, then to the cards and the copy on this computer: if
      // that copy cannot be written, the profile is shown all the same.
      showOwnProfile(pubkey, profile);
      try {
        primeProfileCache(pubkey, profile);
      } catch (err) {
        debug.warn("Could not keep a copy of the profile on this computer:", err);
      }
    };

    clearProfileRetry();
    if (!isRetry) _profileRetryCount = 0;
    let read: ProfileRead;
    try {
      // Each relay on its own: this is what the edit form opens on and the
      // next save is made from, so it has to be the newest there is.
      read = await fetchProfileFromEachRelay(pubkey, { onFound: take });
    } catch {
      read = { status: "unknown" };
    }
    if (get().pubkey !== pubkey) return;

    // The count of tries starts again with any read that is not itself a try.
    set({ ownProfileRead: read.status });
    if (read.status === "found" && read.fromNetwork) {
      take(read.profile);
    } else if (read.status === "found") {
      // Only the built-in relay answered, with this device's own last copy.
      // Shown, but the network is still to be read: a newer profile made
      // elsewhere would otherwise never be seen this session.
      take(read.profile);
      askAgain();
    } else if (read.status === "none") {
      // Every relay answered and none holds one. What is shown stays (a copy
      // from this computer is still the account's profile, and the next save
      // puts it back on the relays), and there is nothing to ask again for.
    } else {
      // Could not tell: no relay was up yet, or one never answered. What is
      // shown stays. This used to blank the profile and take the name out of
      // the saved account, so the sidebar fell back to a key on a slow start.
      // Asked again a few times, as the follow list is: without that, a slow
      // start left the profile unread for the whole session.
      askAgain();
    }

    function askAgain() {
      // Two reads that overlapped would each set a timer; the first to fire
      // then forgot the other's handle, and nothing could cancel it. One try
      // waiting is enough for both.
      if (_profileRetryTimer) return;
      const delay = PROFILE_RETRY_DELAYS_MS[_profileRetryCount];
      if (delay === undefined) return;
      _profileRetryCount++;
      // The handle is let go of by the read it starts (`clearProfileRetry`).
      _profileRetryTimer = setTimeout(() => {
        if (get().pubkey !== pubkey) return;
        _profileRetrying = true;
        void get().fetchOwnProfile();
      }, delay);
    }
  },

  saveProfile: async (fields: ProfileFields, pubkey: string) => {
    // The form was opened for `pubkey`. If another account is signed in by
    // the time Save is pressed, this is not that account's profile to publish.
    if (get().pubkey !== pubkey) throw new Error("Not logged in");
    const profile = await publishProfile(fields, pubkey);
    // It is out. From here on nothing may reject: a failure to note it here
    // would be reported as a failure to publish, and tried again.
    try {
      // The relays hold it now, so it is shown as published, without asking
      // them: a fetch straight after a publish can come back empty or with
      // the profile it replaced. Every card of this account's notes reads
      // the shared cache, and the next launch reads it from the database.
      showOwnProfile(pubkey, profile);
      primeProfileCache(pubkey, profile, "published");
    } catch (err) {
      debug.warn("Profile published, but it could not be shown here:", err);
    }
  },

  adoptEmptyContactList: (pubkey) => {
    if (get().pubkey !== pubkey) return;
    clearFollowsRetry();
    // Anything a relay ever returns for this key is newer than it.
    const list = startedEmpty();
    _followsOwner = pubkey;
    _followsRetryCount = 0;
    _contactBase = { pubkey, list };
    _noListConfirmedFor = pubkey;
    saveCachedContactList(pubkey, list);
    set({ follows: [], followsStatus: "loaded" });
  },

  fetchFollows: async () => {
    const { pubkey } = get();
    if (!pubkey) return;
    clearFollowsRetry();

    // A different account: nothing we hold applies to it. Switch at once rather
    // than leave the previous account's follows on screen (and in reach of a
    // Follow click) while this one loads.
    if (_followsOwner !== pubkey) {
      beginFollowsFor(pubkey);
    } else if (get().followsStatus !== "loaded") {
      set({ followsStatus: "loading" });
    }

    const adopt = (list: ContactListSnapshot) => {
      if (get().pubkey !== pubkey) return;
      const known = _contactBase?.pubkey === pubkey ? _contactBase.list : null;
      const newest = newerContactList(known, list)!;
      _contactBase = { pubkey, list: newest };
      saveCachedContactList(pubkey, newest);
      listReturned("follows", pubkey);
      set({ follows: contactPubkeys(newest.tags), followsStatus: "loaded" });
    };

    let result: ContactListResult;
    try {
      result = await fetchContactList(pubkey, { onFound: adopt });
    } catch {
      result = { status: "unknown" };
    }
    if (get().pubkey !== pubkey) return; // the account changed while we waited

    if (result.status === "found") {
      adopt(result.list);
      _followsRetryCount = 0;
    } else if (_contactBase?.pubkey === pubkey) {
      // We already hold a list, from earlier in this session or from this
      // device's cache. Relays that are quiet, or that have lost it, are no
      // reason to throw it away; the next follow or unfollow republishes it.
    } else if (result.status === "none") {
      _noListConfirmedFor = pubkey;
      set({ follows: [], followsStatus: "loaded" });
      _followsRetryCount = 0;
    } else {
      // Could not tell. Say so, and keep asking for a while: this must never
      // be shown, or acted on, as "follows nobody".
      set({ followsStatus: "unknown" });
      const delay = FOLLOWS_RETRY_DELAYS_MS[_followsRetryCount];
      if (delay !== undefined) {
        _followsRetryCount++;
        _followsRetryTimer = setTimeout(() => {
          _followsRetryTimer = null;
          if (get().pubkey === pubkey) void get().fetchFollows();
        }, delay);
      }
    }
  },

  follow: (pubkey: string) => changeFollow({ add: pubkey }),

  unfollow: (pubkey: string) => changeFollow({ remove: pubkey }),
}));

// A toast's "Undo" or "Try again" is about what the account then signed in
// did. Pressed under another account it would follow, repost or publish as
// the wrong person, so when the account changes those toasts go. Others stay:
// the keychain warning is about a key that still has to be saved, and
// "Relays" on a sign-in notice is about no account in particular.
useUserStore.subscribe((state, previous) => {
  if (state.pubkey === previous.pubkey) return;
  setCurrentAccount(state.pubkey);
  useToastStore.getState().dropAccountToasts();
  useListQuestionStore.getState().close();
  forgetAsked(); // the toast that said it went with the others
  useMediaServersStore.getState().accountChanged(state.pubkey);
});

/**
 * Queue one follow or unfollow.
 *
 * The button answers at once when there is a loaded list to answer from; the
 * real work runs in `applyFollowChange`, one change at a time, and corrects the
 * display if it turns out differently.
 */
function changeFollow(change: { add: string } | { remove: string }): Promise<FollowOutcome> {
  const { getState: get, setState: set } = useUserStore;
  // Runtime guard — UI should already prevent this, but belt-and-suspenders
  if (!getNDK().signer) return Promise.resolve("dropped");
  const me = get().pubkey;
  if (!me) return Promise.resolve("dropped");

  // Reached before fetchFollows ran for this account (every login path calls
  // it, but nothing guarantees it won the race with a click): whatever the
  // store shows belongs to someone else.
  if (_followsOwner !== me) beginFollowsFor(me);

  if (get().followsStatus === "loaded") {
    const shown = get().follows;
    if ("add" in change) {
      if (!shown.includes(change.add)) set({ follows: [...shown, change.add] });
    } else {
      set({ follows: shown.filter((pk) => pk !== change.remove) });
    }
  }

  const run = _followChain.then(() => applyFollowChange(me, change));
  _followChain = run.then(() => undefined, () => undefined);
  return run;
}

const NOT_LOADED = "Couldn't load your follow list, so nothing was changed. Check your relays and try again.";

/**
 * Apply one follow or unfollow to the user's contact list and publish it.
 *
 * A kind 3 is replaceable: publishing one *replaces* the previous list for
 * every client the user owns. So the new list is never built from what happens
 * to be on screen. It is built from the newest list the relays hold right now,
 * merged with anything newer this device knows, and if neither exists and the
 * relays have not confirmed there is no list, nothing is published at all.
 * Before this, a list that had failed to load looked exactly like an empty one,
 * and a single Follow click overwrote it.
 */
async function applyFollowChange(me: string, change: { add: string } | { remove: string }): Promise<FollowOutcome> {
  const { getState: get, setState: set } = useUserStore;
  if (get().pubkey !== me || !getNDK().signer) return "dropped"; // the account changed while this waited its turn

  const adding = "add" in change;
  const target = adding ? change.add : change.remove;
  const known = _contactBase?.pubkey === me ? _contactBase.list : null;

  // Nothing to do — judged against the list itself, not the display, which
  // already shows the change.
  if (known && contactPubkeys(known.tags).includes(target) === adding) {
    set({ follows: contactPubkeys(known.tags) });
    return "done";
  }
  if (!known && !adding && _noListConfirmedFor === me) return "done";

  let result: ContactListResult;
  try {
    // A list we already hold makes a slow relay tolerable, so wait less for it. Not for one that is still to be reviewed.
    result = await fetchContactList(me, known && !isUnconfirmed(known) ? { timeoutMs: 3000 } : {});
  } catch {
    result = { status: "unknown" };
  }
  if (get().pubkey !== me) return "dropped"; // the account changed while we waited

  if (result.status === "none" && !known) _noListConfirmedFor = me;
  const base = result.status === "found" ? newerContactList(known, result.list) : known;
  const mayStartNewList = _noListConfirmedFor === me;

  if (!base && !mayStartNewList) {
    set({ follows: [], followsStatus: "unknown" });
    useToastStore.getState().addToast(NOT_LOADED, "error");
    return "failed";
  }

  const standing = standingOf(result, base);
  if (base && standing !== "usable") {
    set({ follows: contactPubkeys(base.tags), followsStatus: "loaded" });
    if (standing === "ask") askWhoseFollows(me, base, change, result);
    else useToastStore.getState().addToast(NOT_LOADED, "error");
    return "failed";
  }

  // A first list is built from an empty one dated zero, so any list a relay turns up is newer.
  const from: ContactListSnapshot = base ?? { tags: [], content: "", createdAt: 0 };
  const tags = nextContactTags(from.tags, change);
  // Dated as the list will go out (after the one it was built from), until
  // the publish says what the date was.
  const next: ContactListSnapshot = { tags, content: from.content, createdAt: Math.max(Math.floor(Date.now() / 1000), from.createdAt + 1) };
  _contactBase = { pubkey: me, list: next };
  set({ follows: contactPubkeys(tags), followsStatus: "loaded" });

  // Back to the list as the relays have it, which may itself be newer than
  // what this device knew before the attempt.
  const putBack = (message: string): FollowOutcome => {
    _contactBase = base ? { pubkey: me, list: base } : null;
    if (base) saveCachedContactList(me, base);
    set({ follows: base ? contactPubkeys(base.tags) : [], followsStatus: "loaded" });
    useToastStore.getState().addToast(message, "error");
    return "failed";
  };

  try {
    const date = await publishContactList(me, from, tags);
    // The key in hand is not this account's: nothing went out. Signed anyway,
    // this list would have replaced that other account's.
    if (date === null) {
      if (get().pubkey !== me) return "dropped";
      return putBack("Couldn't publish your follow list: Vega does not have this account's key right now. Nothing was changed.");
    }
    // The copy kept here carries the date the relays have, or the next read
    // compares against a date the list never had.
    const sent: ContactListSnapshot = { ...next, createdAt: date };
    if (_contactBase?.pubkey === me && _contactBase.list === next) _contactBase = { pubkey: me, list: sent };
    saveCachedContactList(me, sent);
    return "done";
  } catch {
    // The account changed while it was on its way: not the new account's
    // list to put back, and not its failure to hear.
    if (get().pubkey !== me) return "dropped";
    return putBack("Couldn't publish your follow list. Nothing was changed.");
  }
}
