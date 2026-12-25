// Every event a relay sends is checked before anything in NDK or Vega sees
// it. NDK 3.0.3 does not do that by itself, in two ways, both shown with real
// NDK in `authentic.test.ts`.
//
// 1. It samples. A relay's events stop being checked once the relay has
//    "proved itself". For a relay created after the NDK instance (one added
//    in the Relays view, one from a published relay list, one reached through
//    Relay reach, the built-in relay) a slip in NDK makes that total: after
//    ten good events and the next thirty-second tick, none of its events are
//    checked at all. The NDK constructor builds the pool before it sets
//    `validationRatioFn`, so only the relays of the configured list get the
//    safe default; the rest get a method bound to the wrong object, which
//    works out the share to check as NaN.
//
// 2. Its record of signatures already checked is kept by the id the event
//    *claims*, and nothing compares that id with the hash of the event. A
//    relay sends one honestly signed event under an id of its choosing, then
//    a forged event under the same id: the record says "checked", and the
//    forgery is taken, from any relay, the configured ones included.
//
// Either way a relay could hand Vega an event under anyone's name: a note, a
// profile, or the account's own follow list, which the next Follow click then
// republished under the user's own key.
//
// So Vega checks every event a relay sends itself, before NDK sees it
// (`guardIncomingEvents`): the id must be the hash of what the event says, and
// the signature must be good, checked with nostr-tools. NDK does not check
// those events again (`shouldValidateEvent` below), so its record decides
// nothing for them. An NDK instance not built that way checks every event.

import NDK, { NDKEvent, NDKRelay, type NostrEvent } from "@nostr-dev-kit/ndk";
import { verifyEvent, type Event as SignedEvent } from "nostr-tools/pure";
import { debug } from "../debug";

/** NDK instances whose relays' events Vega checks itself, before NDK sees them. */
const guarded = new WeakSet<NDK>();

/** The NDK instance a relay belongs to. NDK keeps it on the relay's connection. */
function instanceOf(relay: NDKRelay): NDK | undefined {
  return (relay as unknown as { connectivity?: { ndk?: NDK } }).connectivity?.ndk;
}

// NDK decides per relay, per event, whether to check the signature. For a
// guarded instance the answer is no: Vega has checked it already. For any
// other instance it is always yes, never NDK's sampling.
NDKRelay.prototype.shouldValidateEvent = function shouldValidateEvent(this: NDKRelay): boolean {
  const ndk = instanceOf(this);
  return !(ndk && guarded.has(ndk));
};

const HEX_64 = /^[0-9a-f]{64}$/;
const HEX_128 = /^[0-9a-f]{128}$/;

/**
 * Whether an event is what its id says: the right shape, and an id that is
 * the hash of its author, time, kind, tags and content.
 *
 * Not the signature: `isSignedByItsAuthor` adds that.
 */
export function hasItsOwnId(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const event = raw as Partial<NostrEvent>;
  if (typeof event.id !== "string" || !HEX_64.test(event.id)) return false;
  if (typeof event.sig !== "string" || !HEX_128.test(event.sig)) return false;
  try {
    const parsed = new NDKEvent(undefined, event as NostrEvent);
    return parsed.isValid && parsed.getEventHash() === event.id;
  } catch {
    return false;
  }
}

/**
 * Events already found good, by id and signature. The id is checked against
 * the event's hash before this is asked, so a hit means these very bytes were
 * checked. Only successes are kept: a failure must never stand in for a check.
 */
const checked = new Set<string>();
const CHECKED_LIMIT = 4096;

/**
 * Whether an event is what its id says and its author really signed it.
 *
 * The signature is checked with nostr-tools, which hashes the event itself.
 * The same event from a second relay costs a hash and a lookup.
 */
export function isSignedByItsAuthor(raw: unknown): boolean {
  if (!hasItsOwnId(raw)) return false;
  const { id, pubkey, created_at, kind, tags, content, sig } = raw as NostrEvent;
  const key = `${id}${sig}`;
  if (checked.has(key)) return true;
  if (!verifyEvent({ id, pubkey, created_at, kind, tags, content, sig } as SignedEvent)) return false;
  checked.add(key);
  if (checked.size > CHECKED_LIMIT) checked.delete(checked.values().next().value as string);
  return true;
}

/**
 * Put the check in front of an NDK instance, and return the instance.
 *
 * `dispatchEvent` is the one place in NDK where an event from a relay is
 * matched to the subscriptions that want it: NDK's own fetches (profiles,
 * relay lists, a remote signer's replies) as much as Vega's. An event handed
 * round as it is published (`optimisticPublish`) was made and signed here and
 * is let through.
 *
 * **Every `new NDK(...)` in the app goes through this.** A test reads the
 * sources for one that does not.
 */
export function guardIncomingEvents<T extends NDK>(ndk: T): T {
  // Verification stays synchronous and in front of NDK. With NDK's worker
  // (`asyncSigVerification`) NDK would hand an event on before its signature
  // is known; such an instance is refused rather than half guarded.
  if (ndk.asyncSigVerification) throw new Error("Signature verification must be synchronous: see authentic.ts");
  guarded.add(ndk);
  const manager = ndk.subManager;
  const dispatch = manager.dispatchEvent.bind(manager);
  manager.dispatchEvent = (event, relay, optimisticPublish = false) => {
    if (!optimisticPublish && !isSignedByItsAuthor(event)) {
      debug.warn(`[Vega] Dropped an event its author did not sign, from ${relay?.url ?? "an unknown relay"}`);
      return;
    }
    dispatch(event, relay, optimisticPublish);
  };
  return ndk;
}
