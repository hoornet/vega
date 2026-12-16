import { describe, it, expect, vi, beforeEach } from "vitest";
import NDK, { NDKPrivateKeySigner, type NDKEvent } from "@nostr-dev-kit/ndk";

const core = vi.hoisted(() => ({ ndk: null as unknown, publishToNetwork: vi.fn() }));
vi.mock("./core", () => ({ getNDK: () => core.ndk, publishToNetwork: core.publishToNetwork, fetchFromRelay: vi.fn(), isLocalRelayUrl: () => false, refuseAssistantInvocation: () => {} }));

import { publishReplaceableList } from "./lists";

const key = NDKPrivateKeySigner.generate();
const base = (createdAt = 0, content = "") => ({ tags: [], content, createdAt });
beforeEach(() => {
  core.publishToNetwork.mockReset();
  core.ndk = new NDK({ explicitRelayUrls: [], signer: key });
});

describe("publishReplaceableList", () => {
  it("publishes the list signed with the key of the account it belongs to, and gives its date", async () => {
    // A signer can take minutes: the copy kept here must not look newer than the list the relays got.
    vi.useFakeTimers({ toFake: ["Date"], now: 5_000_000 });
    core.publishToNetwork.mockImplementationOnce(async () => { vi.setSystemTime(9_000_000); });
    try { expect(await publishReplaceableList(10063, key.pubkey, base(100, "kept"), [["server", "https://a.example"]])).toBe(5000); } finally { vi.useRealTimers(); }
    const event = core.publishToNetwork.mock.calls[0][0] as NDKEvent;
    expect(event.created_at).toBe(5000);
    expect([event.kind, event.pubkey, event.tags, event.content]).toEqual([10063, key.pubkey, [["server", "https://a.example"]], "kept"]);
    expect(event.verifySignature(false)).toBe(true);
  });

  // Relays keep the newest list. One made on a computer whose clock runs ahead, or in this same second, would stay, and the change be gone.
  it("dates the list after the one it was built from", async () => {
    const ahead = Math.floor(Date.now() / 1000) + 300;
    expect(await publishReplaceableList(10000, key.pubkey, base(ahead), [["p", "x"]])).toBe(ahead + 1);
    const event = core.publishToNetwork.mock.calls[0][0] as NDKEvent;
    expect(event.created_at).toBe(ahead + 1);
    expect(event.verifySignature(false)).toBe(true);
  });

  // Signed with whatever key is in hand, one account's list would replace another's.
  it("publishes nothing with another account's key, or with none", async () => {
    expect(await publishReplaceableList(10000, "f".repeat(64), base(), [["p", "x"]])).toBeNull();
    core.ndk = new NDK({ explicitRelayUrls: [] });
    expect(await publishReplaceableList(10000, key.pubkey, base(), [["p", "x"]])).toBeNull();
    expect(core.publishToNetwork).not.toHaveBeenCalled();
  });
});
