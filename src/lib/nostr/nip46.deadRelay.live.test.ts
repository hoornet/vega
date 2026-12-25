// @vitest-environment node
//
// A bunker:// link that names a relay which is down (#312), with real NDK and a
// bunker in the test. Needs two relays of its own, and `nak` on the PATH for the
// last case, which starts and stops two more (ports 28552 and 28553):
//   nak serve --hostname 127.0.0.2 --port 28550 </dev/null &
//   nak serve --hostname 127.0.0.2 --port 28551 </dev/null &
//   VEGA_NIP46_LIVE=1 npx vitest run src/lib/nostr/nip46.deadRelay.live.test.ts
// node, not jsdom: see nip46.live.test.ts.
import { describe, it, expect, afterEach } from "vitest";
import NDK, { NDKNip46Signer, NDKNostrRpc, NDKPrivateKeySigner, type NDKPool, type NDKRpcRequest } from "@nostr-dev-kit/ndk";
import { acceptSecretEchoAsAck, loginWithTimeout, reconnectWithTimeout } from "./nip46";

declare const process: { env: Record<string, string | undefined> };

const A = "ws://127.0.0.2:28550", B = "ws://127.0.0.2:28551";
/** Three ways for a relay to be down: no such name, nobody listening, and no answer at all. */
const DOWN = {
  "a name that does not resolve": "wss://relay-a.invalid",
  "a port nobody listens on": "ws://127.0.0.2:28559",
  "an address that never answers": "ws://192.0.2.1:7777",
} as const;

const pools: NDKPool[] = [];
const poolOf = (rpc: NDKNostrRpc) => (rpc as unknown as { pool?: NDKPool }).pool;
afterEach(() => {
  for (const pool of pools.splice(0)) for (const relay of pool.relays.values()) relay.disconnect();
});

/**
 * A bunker that acks every `connect`, and answers `switch_relays` with `switchTo`. It listens on
 * each relay separately, so that it can be put on one later (`listenOn`).
 */
async function bunker(switchTo?: string[], relays = [A, B]) {
  const key = NDKPrivateKeySigner.generate();
  const { pubkey } = await key.user();
  const listenOn = async (relay: string) => {
    const ndk = new NDK({ explicitRelayUrls: [relay], enableOutboxModel: false });
    await ndk.connect();
    pools.push(ndk.pool);
    const rpc = new NDKNostrRpc(ndk, key, ndk.debug, [relay]);
    pools.push(poolOf(rpc)!);
    rpc.on("request", async (req: NDKRpcRequest) => {
      const reply = (result: string) => rpc.sendResponse(req.id, req.pubkey, result, 24133);
      if (req.method === "connect") await reply("ack");
      if (req.method === "get_public_key") await reply(pubkey);
      if (req.method === "ping") await reply("pong");
      if (req.method === "switch_relays") await reply(switchTo ? JSON.stringify(switchTo) : "null");
    });
    await rpc.subscribe({ kinds: [24133], "#p": [pubkey] });
  };
  for (const relay of relays) await listenOn(relay);
  const uri = (relays: string[]) =>
    `bunker://${pubkey}?${relays.map((r) => `relay=${encodeURIComponent(r)}`).join("&")}&secret=once`;
  return { pubkey, uri, listenOn };
}

interface Relay { kill(): boolean }
async function startRelay(port: number): Promise<Relay> {
  // A variable specifier: Vega has no @types/node, and only this test needs a process.
  const childProcess = "node:child_process";
  const { spawn } = (await import(/* @vite-ignore */ childProcess)) as {
    spawn(command: string, args: string[], options: { stdio: "ignore" }): Relay;
  };
  const relay = spawn("nak", ["serve", "--hostname", "127.0.0.2", "--port", String(port)], { stdio: "ignore" });
  await new Promise((resolve) => setTimeout(resolve, 1000));
  return relay;
}

/** A request that goes to the signer every time (NDK answers `getPublicKey` from memory once it knows). */
function ping(signer: NDKNip46Signer, to: string, ms: number) {
  return new Promise<string>((resolve, reject) => {
    setTimeout(() => reject(new Error("no answer to ping")), ms);
    void signer.rpc.sendRequest(to, "ping", [], 24133, (response) => resolve(response.result));
  });
}

async function until(what: () => boolean, ms: number) {
  const started = Date.now();
  while (!what()) {
    if (Date.now() - started > ms) throw new Error("gave up waiting");
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

function signerFor(uri: string) {
  const signer = NDKNip46Signer.bunker(new NDK({ enableOutboxModel: false }), uri);
  acceptSecretEchoAsAck(signer);
  pools.push(poolOf(signer.rpc)!);
  return signer;
}

const timed = async <T>(what: () => Promise<T>) => {
  const started = Date.now();
  const result = await what();
  return { result, ms: Date.now() - started };
};

describe.runIf(process.env.VEGA_NIP46_LIVE)("a bunker link with a relay that is down", () => {
  for (const [how, down] of Object.entries(DOWN)) {
    it.each([["first", true], ["last", false]])(`logs in with the dead relay listed %s: ${how}`, async (_where, first) => {
      const b = await bunker();
      const signer = signerFor(b.uri(first ? [down, A] : [A, down]));
      const { result, ms } = await timed(() => loginWithTimeout(signer, { timeoutMs: 6000 }));
      expect(result.pubkey).toBe(b.pubkey);
      expect(ms).toBeLessThan(4000);

      // The start after a restart goes through the same connect.
      const restored = await NDKNip46Signer.fromPayload(signer.toPayload(), new NDK({ enableOutboxModel: false }));
      acceptSecretEchoAsAck(restored);
      pools.push(poolOf(restored.rpc)!);
      expect((await reconnectWithTimeout(restored, { timeoutMs: 6000 })).pubkey).toBe(b.pubkey);
    }, 40_000);
  }

  it("does not wait when every relay in the link is up", async () => {
    const b = await bunker();
    const { result, ms } = await timed(() => loginWithTimeout(signerFor(b.uri([A, B])), { timeoutMs: 6000 }));
    expect(result.pubkey).toBe(b.pubkey);
    expect(ms).toBeLessThan(1000);
  }, 20_000);

  it("uses a relay that was down at login once it is up, when the other one goes", async () => {
    const C = "ws://127.0.0.2:28552", D = "ws://127.0.0.2:28553";
    const d = await startRelay(28553);
    let c: Relay | undefined;
    try {
      const b = await bunker(undefined, [D]);
      const signer = signerFor(b.uri([C, D]));
      expect((await loginWithTimeout(signer, { timeoutMs: 6000 })).pubkey).toBe(b.pubkey);

      c = await startRelay(28552);
      await b.listenOn(C);
      // NDK does not try a relay in the signer's pool again after its first connect failed; a
      // request does, since the relay is in the set requests go to.
      expect(await ping(signer, b.pubkey, 8000)).toBe("pong");
      await until(() => !!poolOf(signer.rpc)?.relays.get(`${C}/`)?.connected, 10_000);
      d.kill();
      await until(() => !poolOf(signer.rpc)?.relays.get(`${D}/`)?.connected, 10_000);

      expect(await ping(signer, b.pubkey, 8000)).toBe("pong");
    } finally {
      d.kill();
      c?.kill();
    }
  }, 90_000);

  it("logs in when the bunker moves the connection to relays one of which is down", async () => {
    const b = await bunker([A, DOWN["a port nobody listens on"]]);
    const signer = signerFor(b.uri([A]));
    expect((await loginWithTimeout(signer, { timeoutMs: 6000 })).pubkey).toBe(b.pubkey);
  }, 40_000);
});
