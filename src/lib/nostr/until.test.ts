import { describe, it, expect, vi, beforeEach } from "vitest";
import type { NDKEvent, NDKFilter } from "@nostr-dev-kit/ndk";

// The shared time window of requests for the newest events.
const asked = vi.hoisted(() => ({ filters: [] as unknown[], answer: (() => []) as (filter: { until?: number }) => unknown[] }));
vi.mock("./core", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getNDK: () => ({
    signer: {},
    subscribe: (filter: { until?: number }) => {
      asked.filters.push(filter);
      return {
        on: (event: string, cb: (e?: unknown) => void) => {
          if (event === "event") queueMicrotask(() => asked.answer(filter).forEach((e) => cb(e)));
          if (event === "eose") queueMicrotask(() => cb());
        },
      };
    },
  }),
  stopSubscription: () => {},
  fetchWithTimeout: async (_ndk: unknown, filter: { until?: number }) => { asked.filters.push(filter); return new Set(asked.answer(filter)); },
  isOutboxRelaysEnabled: () => false,
}));
const unwrapped = vi.hoisted(() => ({ message: undefined as unknown }));
vi.mock("./unwrap", () => ({ openGiftWrap: async () => unwrapped.message, InvalidGiftWrap: class extends Error {} }));

import { fetchMentions, fetchNewFollowers, fetchFollowers } from "./social";
import { fetchZapsReceived } from "./engagement";
import { fetchNewDMs, fetchDMConversations, fetchGiftWraps } from "./dms";
import { newestEvents } from "./until";

const ME = "a".repeat(64);
const now = () => Math.floor(Date.now() / 1000);
const event = (id: string, created_at: number) => ({ id, created_at, pubkey: "b".repeat(64), tags: [], kind: 4 }) as unknown as NDKEvent;
const filters = () => asked.filters as NDKFilter[];
beforeEach(() => { asked.filters = []; asked.answer = () => []; unwrapped.message = undefined; });

describe("relay request time windows", () => {
  it.each([
    ["mentions", () => fetchMentions(ME, 1000, 10), 1],
    ["new followers", () => fetchNewFollowers(ME, 1000, 5), 1],
    ["followers", () => fetchFollowers(ME, 200), 1],
    ["zaps", () => fetchZapsReceived(ME, 10), 1],
    ["new messages, both kinds", () => fetchNewDMs(ME, 1000, 20), 2],
  ])("%s", async (_what, ask, requests) => {
    await ask();
    expect(filters()).toHaveLength(requests);
    for (const { until } of filters()) {
      // Allow for clock differences.
      expect(until).toBeGreaterThanOrEqual(now() + 3600);
      expect(until).toBeLessThanOrEqual(now() + 2 * 86_400);
    }
  });

  it("applies to everything received in the conversation list, and not to what was sent from here", async () => {
    await fetchDMConversations(ME);
    expect(filters()).toHaveLength(3);
    expect(filters().filter((f) => f.until === undefined).map((f) => f.authors)).toEqual([[ME]]);
  });
});

describe("newestEvents", () => {
  const later = event("later", now() + 900);
  const earlier = event("earlier", now() - 60);

  it("asks once more up to now when the answer reaches past it", async () => {
    const ask = vi.fn(async (until: number) => (until > now() + 3600 ? [later] : [later, earlier]));
    expect((await newestEvents(ask)).map((e) => e.id)).toEqual(["later", "earlier"]);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(Math.abs(ask.mock.calls[1][0] - now())).toBeLessThanOrEqual(1);
  });

  it.each([["is empty", []], ["is all from before now", [earlier]]])("asks once when the answer %s", async (_what, answer) => {
    const ask = vi.fn(async () => answer);
    expect(await newestEvents(ask)).toEqual(answer);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["mentions", (limit: number) => fetchMentions(ME, 1000, limit)],
    ["new followers", (limit: number) => fetchNewFollowers(ME, 1000, limit)],
    ["zaps", (limit: number) => fetchZapsReceived(ME, limit)],
    ["gift wraps", (limit: number) => fetchGiftWraps(ME, limit, 1000)],
  ])("is how %s are fetched", async (_what, ask) => {
    asked.answer = (filter) => (filter.until! > now() + 3600 ? [later] : [earlier]);
    expect((await ask(1)).map((e) => e.id).sort()).toEqual(["earlier", "later"]);
  });
});

describe("the date inside a message", () => {
  it("is held to the same window when new ones are asked for", async () => {
    const received = async (id: string, created_at: number) => {
      asked.answer = (filter) => ((filter as NDKFilter).kinds?.includes(1059 as never) ? [{ ...event(`wrap-${id}`, now() - 60), kind: 1059 }] : []);
      unwrapped.message = { ...event(id, created_at), kind: 14 };
      return (await fetchNewDMs(ME, 1000, 20)).map((e) => e.id);
    };
    expect(await received("inside", now() + 900)).toEqual(["inside"]);
    expect(await received("outside", now() + 2 * 86_400)).toEqual([]);
  });
});
