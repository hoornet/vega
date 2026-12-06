---
paths:
  - "src/lib/nostr/authentic*.ts"
  - "src/lib/nostr/core.ts"
  - "src/lib/nostr/search.ts"
  - "src/lib/lightning/nwc.ts"
---
## Events are checked before anything sees them

A Nostr client trusts nothing a relay says: an event counts because its author signed it. NDK 3.0.3 does not hold to that by itself, in two ways. Both let a relay hand Vega an event under anyone's name: a note, a profile, or the account's own follow list, which the next Follow click then republished under the user's own key. Both are shown with real NDK in `src/lib/nostr/authentic.test.ts`, each attack once against NDK as it comes (where it gets through) and once as the app builds it.

- **NDK samples signatures.** A relay's events stop being checked once the relay has "proved itself" (`shouldValidateEvent`, `validationRatioFn`). For a relay created after the NDK instance (one added in the Relays view, one from a published relay list, one reached through Relay reach, the built-in relay) a slip in NDK makes that total: the constructor builds the pool before it sets `validationRatioFn`, so only relays of the configured list get the safe default, and the rest get a method bound to the wrong object that works out the share to check as `NaN`. After ten good events and the next thirty-second tick, nothing such a relay sends is checked.
- **NDK's record of checked signatures is kept by the id an event claims**, and nothing compares that id with the hash of the event. A relay sends one honestly signed event under an id of its choosing, then a forged event under the same id within a minute: the record says "checked". This works from any relay, the configured ones included, and with every signature checked.
- **The fix is two rules in `src/lib/nostr/authentic.ts`.** Every relay's events are always checked (`NDKRelay.prototype.shouldValidateEvent` returns true). And an event whose id is not the hash of its own author, time, kind, tags and content is dropped before NDK looks at it (`guardIncomingEvents`, in front of `subManager.dispatchEvent`, the one place NDK matches an event from a relay to the subscriptions that want it, its own fetches included). The second rule is what makes NDK's "once per id" record sound.
- **Every `new NDK(...)` goes through `guardIncomingEvents`.** Six do: the main instance and the one that replaces it on a reset, the three wallet connections (keysend, invoice, the probe), the search relays. A test reads the sources for a `new NDK(` without the wrap in front of it; it is a lint, so keep new sites in that shape.
- **Verification must stay synchronous.** With NDK's worker (`signatureVerificationWorker`, `asyncSigVerification`) an event is handed to its subscription before the signature is known, and a bad one only raises `event:invalid-sig` afterwards; the id check does not cover a correct id over a forged signature. `guardIncomingEvents` refuses such an instance. If feed load ever needs verification off the main thread, that event has to be handled first.
- **Setting `validationRatioFn: () => 1` is not enough**, and setting `initialValidationRatio` and `lowestValidationRatio` to 1 does nothing at all for the first problem (still `NaN`). Neither touches the second.
- **Cost.** The id check is a hash, about five microseconds an event. Signatures were already checked for the relays of the configured list, which is where almost all events come from.
- **Private messages were not affected.** A gift wrap's sender is held to by NIP-44's authenticated encryption, not by the seal's signature alone.
- **Still open.** NDK also records a *failed* check by id for a minute. A relay that sends a real event with a broken signature first can make NDK drop the genuine copies from other relays for that minute: suppression, not forgery. Closing it needs NDK's own verification replaced, which is one more reason to fork or vendor NDK.
- **When NDK is upgraded, run `authentic.test.ts` first.** Its "by NDK as it comes" cases say what NDK does alone. If one of them starts failing, NDK changed, and the rule it stood for may no longer be needed, or may no longer be reached.
