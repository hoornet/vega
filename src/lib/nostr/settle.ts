import type { NDKRelay } from "@nostr-dev-kit/ndk";

/**
 * Wait for relays that are still connecting, and return those that are up.
 *
 * Returns as soon as every relay is up. Otherwise, once the first relay that `counts` is up, the
 * others get a moment more: `settleMs`, or as long again as the first one took, since over Tor
 * the first takes seconds and so do the others. After `maxWaitMs` it returns whatever is up,
 * which can be nothing. An empty list is never "every relay up": it waits the whole `maxWaitMs`.
 *
 * The start uses it for the relay list (`relaysToAsk`, #311), counting only relays other than the
 * built-in one. A bunker login uses it for the relays in the link (#312), where every relay counts.
 */
export async function settledRelays(
  relays: () => NDKRelay[],
  counts: (relay: NDKRelay) => boolean,
  maxWaitMs: number,
  settleMs: number,
): Promise<NDKRelay[]> {
  const started = Date.now();
  let firstUpAt: number | null = null;
  for (;;) {
    const all = relays();
    const up = all.filter((r) => r.connected);
    const now = Date.now();
    if (up.some(counts)) {
      firstUpAt ??= now;
      if (up.length === all.length || now - firstUpAt >= Math.max(settleMs, firstUpAt - started)) return up;
    }
    if (now - started >= maxWaitMs) return up;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
