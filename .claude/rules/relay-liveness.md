---
paths:
  - "src/lib/nostr/core.ts"
  - "src/lib/nostr/fetchTotals.ts"
  - "src/stores/feed.ts"
  - "src/components/dm/**"
---
## Relay liveness

`relay.connected` answers "did this socket ever open", not "is anything reachable". A network taken away without a FIN or RST — a KVM switch, a suspended laptop, an interface handover — leaves the socket ESTABLISHED. NDK 3.0.3 does have a keepalive (checked 2026-10-11): a REQ probe after 120 s of silence, a 5 s `readyState` check and a sleep detector, and `handleStaleConnection` closes the socket before reconnecting. So a dead socket is closed within about two minutes, but the flag reads `true` until then, reads `true` again on the new socket while the network is still gone, and a close sent with the uplink down never reaches the server (which is why relay-side keepalive matters too). Issue #65: Messages stopped loading and only an app restart fixed it. An earlier version of this section said NDK has no heartbeat; the heartbeat exists, and the rules below hold because the flag lies between its probes.

- **Liveness comes from fetch outcomes, never from socket state.** An EOSE proves a relay answered; three consecutive fetches that time out having collected nothing mark the pool silent (`isPoolSilent()`). Everything that asks "are we connected?" consults that as well as the flag.
- **Never re-add an active probe.** `2e03c6c` had one: it force-disconnected relays whose 3s probe timed out, killing healthy-but-slow relays and death-spiralling against `resetNDK`. Nothing may disconnect a relay on suspicion. Reporting is safe; disconnecting is not.
- **The relay badge follows the connection monitor, not the sockets.** With the feed store's `connected` false it reads "N relays, not answering" in red, whatever `relay.connected` says, and its list says the dots are open sockets, not listeners. It read "5/6 relays" in green through a whole offline test on 2026-10-12.
- **The embedded relay must never answer the question.** It lives on `ws://127.0.0.1` and survives any network failure, so `some(r => r.connected)` was permanently true for anyone who enabled it — silently disarming `ensureConnected` *and* the feed store's monitor. Excluded from both, with a fallback so a pool holding only local relays still counts.
- **A verdict that cannot be revisited is a deadlock.** Every path that could clear the silent streak is gated behind `ensureConnected`, so returning a bare `false` made the DM view's "Try again" a button that could never succeed. It re-tests with one cheap fetch, which feeds the same signal and clears the streak when the pool is genuinely back.
- **The connection monitor's escalation was dead code from the start.** `if (offlineStreak >= 3 && get().connected)` set `connected` to `false` as its first statement, so every later tick skipped the block: the per-tick `connect()` retry and the 30s `resetNDK()` had never once fired. It went unnoticed because cleanly-closed sockets are reconnected by NDK itself — only a half-open socket needs the ladder, and that is exactly when it wasn't there.
- **Reproduce with `SIGSTOP`, not a firewall.** Freezing the relay process holds the connection ESTABLISHED while nothing is answered — a real half-open socket, no privileges. Start it **detached** (`setsid nohup`): a supervisor that reaps stopped children turns the freeze into a clean close, which silently tests the wrong thing. `connectionLiveness.live.test.ts` asserts `relay.connected === true` mid-test for exactly that reason, and caught it.
- Messages is where any relay outage surfaces first, because it is the only major view with no SQLite cache — everything else keeps rendering what it already had and looks healthy.
