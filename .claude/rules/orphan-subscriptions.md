---
paths:
  - "src/lib/nostr/core.ts"
  - "src/lib/nostr/relayAuth.ts"
  - "src/lib/notificationPoller.ts"
  - "src/stores/feed.ts"
---
## Orphan relay subscriptions

`sub.stop()` on a subscription that is RUNNING and has never EOSEd hits an early `return` in NDK's `NDKRelaySubscription.removeItem`, which skips both the CLOSE frame and `cleanup()`. Skipping `cleanup()` strands the `relay.once("authed", reExecuteAfterAuth)` listener that `execute()` registers whenever `relay.status < AUTHENTICATED`. When `authed` later fires, that zero-item subscription re-executes with no filters, and `req()` builds its frame as ``["REQ","${subId}",${JSON.stringify(filters).substring(1)}`` — where `JSON.stringify([]).substring(1)` is `"]"`, putting `["REQ","<id>",]` on the wire. That is invalid JSON; relays treat a parse error as fatal, so the socket drops, NDK reconnects, the relay re-challenges, and each cycle costs another signature.

A relay answering `CLOSED auth-required:` never sends EOSE, so this is the shape every auth-blocked fetch leaves behind, and the 60s notification poller manufactures two per minute per auth-required relay. `pruneOrphanRelaySubscriptions` sweeps them, and the policy calls it before returning `true` — the last hook before the ghosts discharge, since tseep emits synchronously.
