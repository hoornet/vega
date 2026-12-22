// @vitest-environment node
//
// The start with a relay in the list that never comes up. Uses its own relays:
//   nak serve --hostname 127.0.0.2 --port 28548 </dev/null &
//   nak serve --hostname 127.0.0.2 --port 28549 </dev/null &
//   VEGA_START_LIVE=1 npx vitest run src/lib/nostr/startWithDeadRelay.live.test.ts
// Not 127.0.0.1: an address there reads as Vega's built-in relay.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Avoids a dev-dependency on @types/node just for one env lookup.
declare const process: { env: Record<string, string | undefined> };

const A = "ws://127.0.0.2:28548", B = "ws://127.0.0.2:28549";
const DEAD = "wss://relay-a.invalid";

async function start(list: string[]) {
  vi.resetModules();
  localStorage.clear();
  localStorage.setItem("wrystr_vega_relay_added", "1");
  localStorage.setItem("wrystr_relays", JSON.stringify(list));
  localStorage.setItem("wrystr_use_author_relays", "false");
  return import("./core");
}
const time = async (what: () => Promise<unknown>) => { const t = Date.now(); await what(); return Date.now() - t; };

describe.runIf(process.env.VEGA_START_LIVE)("starting with a relay that is down", () => {
  let core: Awaited<ReturnType<typeof start>>;
  beforeEach(() => { vi.useRealTimers(); });
  afterEach(() => { for (const r of core.getNDK().pool.relays.values()) r.disconnect(); });
  const up = () => [...core.getNDK().pool.relays.values()].filter((r) => r.connected).map((r) => r.url).sort();

  it.each([["last", [A, B, DEAD]], ["first", [DEAD, A, B]]])("connects in under two seconds, dead relay listed %s", async (_where, list) => {
    core = await start(list);
    expect(await time(() => core.connectToRelays())).toBeLessThan(2000);
    expect(up()).toEqual([`${A}/`, `${B}/`]);
  }, 20_000);

  it("the same for the first view that asks for a connection", async () => {
    core = await start([A, B, DEAD]);
    let connected = false;
    expect(await time(async () => { connected = await core.ensureConnected(); })).toBeLessThan(2000);
    expect(connected).toBe(true);
    expect(up()).toEqual([`${A}/`, `${B}/`]);
  }, 20_000);

  it("the same after a reset", async () => {
    core = await start([A, B, DEAD]);
    expect(await time(() => core.resetNDK())).toBeLessThan(2000);
    expect(up()).toEqual([`${A}/`, `${B}/`]);
  }, 20_000);

  it("waits for nothing when every relay is up", async () => {
    core = await start([A, B]);
    expect(await time(() => core.connectToRelays())).toBeLessThan(500);
    expect(up()).toEqual([`${A}/`, `${B}/`]);
  }, 20_000);
});
