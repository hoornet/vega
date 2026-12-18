import { describe, it, expect, vi, beforeEach } from "vitest";
import NDK, { NDKPrivateKeySigner, type NDKEvent } from "@nostr-dev-kit/ndk";

// The follow list and the relay list are each one account's: signed with
// whatever key was in hand, one account's list replaced another's. An article
// went out under whichever account's key was in hand.
const core = vi.hoisted(() => ({ ndk: null as unknown, publishToNetwork: vi.fn(), assistantOn: false }));
vi.mock("./core", () => ({
  getNDK: () => core.ndk,
  publishToNetwork: core.publishToNetwork,
  // The real guard is tested in publishGuard.test.ts; here only where it runs.
  refuseAssistantInvocation: (event: NDKEvent) => {
    if (core.assistantOn && (event.content ?? "").startsWith("@vega")) throw new Error("it starts with @vega");
  },
  fetchFromRelay: vi.fn(),
  fetchWithTimeout: vi.fn(),
  heardFromNetwork: vi.fn(),
  withTimeout: vi.fn(),
  isOutboxRelaysEnabled: () => false,
  isLocalRelayUrl: () => false,
  builtInRelayTest: () => () => false,
  FEED_TIMEOUT: 1,
  SINGLE_TIMEOUT: 1,
  RETIRED_VEGA_RELAY: "wss://retired.example",
  VEGA_RELAY: "wss://vega.example",
}));

import { publishContactList } from "./social";
import { publishRelayList } from "./relays";
import { publishArticle } from "./articles";

const mine = NDKPrivateKeySigner.generate();
const other = NDKPrivateKeySigner.generate();
const sent = () => core.publishToNetwork.mock.calls[0][0] as NDKEvent;

beforeEach(() => {
  core.publishToNetwork.mockReset();
  core.assistantOn = false;
  core.ndk = new NDK({ explicitRelayUrls: [], signer: mine });
});

describe("publishContactList", () => {
  it("signs the follow list with the account's own key, keeps the content, and dates it after the list it was built from", async () => {
    const ahead = Math.floor(Date.now() / 1000) + 300; // made on a computer whose clock runs ahead
    const date = await publishContactList(mine.pubkey, { tags: [["p", "a"]], content: "{\"wss://r.example\":{}}", createdAt: ahead }, [["p", "a"], ["p", "b"]]);
    expect(date).toBe(ahead + 1);
    const event = sent();
    expect([event.kind, event.pubkey, event.created_at, event.content, event.tags]).toEqual([3, mine.pubkey, ahead + 1, "{\"wss://r.example\":{}}", [["p", "a"], ["p", "b"]]]);
    expect(event.verifySignature(false)).toBe(true);
  });

  it("publishes nothing when the key in hand is another account's, or there is none", async () => {
    core.ndk = new NDK({ explicitRelayUrls: [], signer: other });
    expect(await publishContactList(mine.pubkey, { tags: [], content: "", createdAt: 0 }, [["p", "a"]])).toBeNull();
    core.ndk = new NDK({ explicitRelayUrls: [] });
    expect(await publishContactList(mine.pubkey, { tags: [], content: "", createdAt: 0 }, [["p", "a"]])).toBeNull();
    expect(core.publishToNetwork).not.toHaveBeenCalled();
  });
});

// A remote signer can answer with no signature. Sent on like that, the event
// would be signed again on its way out with whatever key NDK holds by then.
describe("a signer that answers with no signature", () => {
  const unsigned = () => {
    const signer = NDKPrivateKeySigner.generate();
    const silent = Object.create(signer) as NDKPrivateKeySigner;
    silent.sign = async () => "";
    return silent;
  };

  it("publishes no follow list and no relay list", async () => {
    const silent = unsigned();
    const pubkey = (await silent.user()).pubkey;
    core.ndk = new NDK({ explicitRelayUrls: [], signer: silent });
    await expect(publishContactList(pubkey, { tags: [], content: "", createdAt: 0 }, [["p", "a"]])).rejects.toThrow("did not sign");
    await expect(publishRelayList(pubkey, ["wss://a.example"])).rejects.toThrow("did not sign");
    expect(core.publishToNetwork).not.toHaveBeenCalled();
  });
});

describe("publishRelayList", () => {
  it("signs the relay list with the account's own key", async () => {
    await publishRelayList(mine.pubkey, ["wss://a.example", "wss://b.example"]);
    const event = sent();
    expect([event.kind, event.pubkey, event.tags]).toEqual([10002, mine.pubkey, [["r", "wss://a.example"], ["r", "wss://b.example"]]]);
    expect(event.verifySignature(false)).toBe(true);
  });

  it("refuses, publishing nothing, when the key in hand is another account's, or there is none", async () => {
    core.ndk = new NDK({ explicitRelayUrls: [], signer: other });
    await expect(publishRelayList(mine.pubkey, ["wss://a.example"])).rejects.toThrow("Vega does not have this account's key");
    core.ndk = new NDK({ explicitRelayUrls: [] });
    await expect(publishRelayList(mine.pubkey, ["wss://a.example"])).rejects.toThrow("Vega does not have this account's key");
    expect(core.publishToNetwork).not.toHaveBeenCalled();
  });
});

describe("publishArticle", () => {
  const fields = { title: "On relays", content: "Relays are where notes live.", tags: ["nostr"] };
  beforeEach(() => core.publishToNetwork.mockResolvedValue(new Set(["wss://a.example"])));

  it("signs the article with the key of the account on screen", async () => {
    const { event } = await publishArticle(fields, mine.pubkey);
    expect([event.kind, event.pubkey, event.content]).toEqual([30023, mine.pubkey, "Relays are where notes live."]);
    expect(event.verifySignature(false)).toBe(true);
    expect(sent()).toBe(event);
  });

  it("refuses, publishing nothing, when the key in hand is another account's, or there is none", async () => {
    core.ndk = new NDK({ explicitRelayUrls: [], signer: other });
    await expect(publishArticle(fields, mine.pubkey)).rejects.toThrow("Vega does not have this account's key");
    core.ndk = new NDK({ explicitRelayUrls: [] });
    await expect(publishArticle(fields, mine.pubkey)).rejects.toThrow("Vega does not have this account's key");
    expect(core.publishToNetwork).not.toHaveBeenCalled();
  });
  it("refuses an article that asks the assistant before a signer sees it", async () => {
    core.assistantOn = true;
    const sign = vi.spyOn(mine, "sign");
    await expect(publishArticle({ ...fields, content: "@vega summarise this" }, mine.pubkey)).rejects.toThrow("it starts with @vega");
    expect(sign).not.toHaveBeenCalled();
    expect(core.publishToNetwork).not.toHaveBeenCalled();
    sign.mockRestore();
  });

  it("publishes an update as the account that wrote the article, at its address", async () => {
    const { event } = await publishArticle({ ...fields, dTag: "on-relays-1", publishedAt: 1_600_000_000, author: mine.pubkey }, mine.pubkey);
    expect(event.pubkey).toBe(mine.pubkey);
    expect(event.verifySignature(false)).toBe(true);
    expect(event.tags).toContainEqual(["d", "on-relays-1"]);
    expect(sent()).toBe(event);
  });

  it("refuses an update to another account's article, or one that does not say whose, before a signer sees it", async () => {
    const sign = vi.spyOn(mine, "sign");
    const asked = vi.spyOn(mine, "user");
    await expect(publishArticle({ ...fields, dTag: "on-relays-1", author: other.pubkey }, mine.pubkey)).rejects.toThrow("another account's article");
    await expect(publishArticle({ ...fields, dTag: "on-relays-1" }, mine.pubkey)).rejects.toThrow("Vega does not know which account wrote this article");
    expect(sign).not.toHaveBeenCalled();
    expect(asked).not.toHaveBeenCalled();
    expect(core.publishToNetwork).not.toHaveBeenCalled();
    sign.mockRestore();
    asked.mockRestore();
  });
});
