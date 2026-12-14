// @vitest-environment node
//
// node, not jsdom: see nip46.live.test.ts.
import { describe, it, expect } from "vitest";
import NDK, { NDKNip46Signer, NDKNostrRpc, NDKPrivateKeySigner, type NDKRpcRequest } from "@nostr-dev-kit/ndk";
import { acceptSecretEchoAsAck, connectWithTimeout, loginWithTimeout, reconnectWithTimeout } from "./nip46";

declare const process: { env: Record<string, string | undefined> };

/**
 * A bunker whose link secret works once, over a real relay and with real NDK.
 *
 * Skipped unless VEGA_ONETIME_RELAY is set:
 *
 *   nak serve --port 10547 &
 *   VEGA_ONETIME_RELAY=ws://localhost:10547 npx vitest run nip46.onetime
 *
 * The bunker below imitates two signers' rules, read from their source in
 * November 2026. Signet 1.20.0: an unknown client waits for its user behind an
 * `auth_url` reply, a known one is acked, and a spent secret is "Not
 * authorized" whoever sends it. nsec.app (noauth): a spent secret gets no answer.
 */
const RELAY = process.env.VEGA_ONETIME_RELAY;

async function freshNdk() {
  const ndk = new NDK({ explicitRelayUrls: [RELAY!], enableOutboxModel: false });
  await ndk.connect();
  await new Promise((r) => setTimeout(r, 500));
  return ndk;
}

async function oneTimeBunker({ approvalMs, spent }: { approvalMs: number; spent: "refuse" | "ignore" }) {
  const ndk = await freshNdk();
  const key = NDKPrivateKeySigner.generate();
  const { pubkey } = await key.user();
  const unspent = new Set(["once"]);
  const clients = new Set<string>();
  const connects: string[][] = [];
  const rpc = new NDKNostrRpc(ndk, key, ndk.debug, [RELAY!]);
  rpc.on("request", async (req: NDKRpcRequest) => {
    const reply = (result: string, error?: string) => rpc.sendResponse(req.id, req.pubkey, result, 24133, error);
    if (req.method === "connect") {
      connects.push(req.params);
      const secret = req.params[1];
      if (secret && !unspent.delete(secret)) {
        if (spent === "refuse") await reply("error", "Not authorized");
        return;
      }
      if (!clients.has(req.pubkey)) {
        await reply("auth_url", "https://signer.example/requests/1");
        await new Promise((r) => setTimeout(r, approvalMs));
        clients.add(req.pubkey);
      }
      await reply("ack");
    } else if (clients.has(req.pubkey)) {
      if (req.method === "get_public_key") await reply(pubkey);
      if (req.method === "switch_relays") await reply("null");
    }
  });
  await rpc.subscribe({ kinds: [24133], "#p": [pubkey] });
  return { uri: `bunker://${pubkey}?relay=${encodeURIComponent(RELAY!)}&secret=once`, pubkey, connects };
}

async function login(uri: string, timeoutMs?: number) {
  const signer = NDKNip46Signer.bunker(await freshNdk(), uri);
  acceptSecretEchoAsAck(signer);
  await loginWithTimeout(signer, { timeoutMs });
  return signer;
}

async function restarted(payload: string) {
  const signer = await NDKNip46Signer.fromPayload(payload, await freshNdk());
  acceptSecretEchoAsAck(signer);
  return signer;
}

describe.skipIf(!RELAY)("NIP-46 with a one-time secret", () => {
  for (const spent of ["refuse", "ignore"] as const) {
    it(`reconnects after a restart and a switch when a spent secret is met with: ${spent}`, async () => {
      const bunker = await oneTimeBunker({ approvalMs: 100, spent });
      const signer = await login(bunker.uri);
      const payload = signer.toPayload();
      expect(JSON.parse(bunker.connects[0][3]).name).toBe("Vega");

      // What Vega up to v0.16.4 did at every start.
      const before = await restarted(payload);
      await expect(connectWithTimeout(before, { timeoutMs: 2000 })).rejects.toBeDefined();

      const after = await restarted(payload);
      expect((await reconnectWithTimeout(after, { timeoutMs: 3000 })).pubkey).toBe(bunker.pubkey);
      expect(bunker.connects[bunker.connects.length - 1][1]).toBeUndefined();
      expect(bunker.connects.slice(1).some((params) => params.length > 2)).toBe(false);

      // The same session, switching back to the account.
      expect((await reconnectWithTimeout(signer, { timeoutMs: 3000 })).pubkey).toBe(bunker.pubkey);
    }, 60000);
  }

  it("waits for a person who takes longer than the time limit", async () => {
    const bunker = await oneTimeBunker({ approvalMs: 6000, spent: "refuse" });
    const signer = await login(bunker.uri, 3000);
    expect(signer.pubkey).toBe(bunker.pubkey);
    expect(bunker.connects).toHaveLength(1);
  }, 60000);
});
