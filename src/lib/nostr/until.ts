import type { NDKEvent } from "@nostr-dev-kit/ndk";

/** The upper bound for recent events: one day ahead, to allow for clock differences. */
export const untilTomorrow = (): number => Math.floor(Date.now() / 1000) + 86_400;

/**
 * The newest events of a request with a `limit`, up to tomorrow. An answer
 * that reaches past now may have left out some from before it, so those are
 * asked for as well. Also when it holds fewer than the limit: a relay can have
 * a lower one of its own.
 */
export async function newestEvents(ask: (until: number) => Promise<Iterable<NDKEvent>>): Promise<NDKEvent[]> {
  const events = [...(await ask(untilTomorrow()))];
  const now = Math.floor(Date.now() / 1000);
  if (!events.some((e) => (e.created_at ?? 0) > now)) return events;
  const have = new Set(events.map((e) => e.id));
  return [...events, ...[...(await ask(now))].filter((e) => !have.has(e.id))];
}
