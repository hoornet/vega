import { describe, it, expect } from "vitest";
import NDK, { NDKEvent, NDKPrivateKeySigner, NDKUser } from "@nostr-dev-kit/ndk";
import { InvalidGiftWrap, openGiftWrap } from "./unwrap";

type Raw = { id: string; pubkey: string; kind: number; created_at: number; content: string; tags: string[][]; sig: string };

const recipient = NDKPrivateKeySigner.generate();
const sender = NDKPrivateKeySigner.generate();
const now = () => Math.floor(Date.now() / 1000);
const to = (signer: NDKPrivateKeySigner) => new NDKUser({ pubkey: signer.pubkey });

/** A NIP-17 message from `from`, unsigned, with its id. */
function message(from: string, content = "hello"): Record<string, unknown> {
  const rumor = new NDKEvent(undefined, { kind: 14, content, created_at: now(), tags: [["p", recipient.pubkey]], pubkey: from } as never);
  const raw = { ...rumor.rawEvent(), id: rumor.getEventHash() } as Record<string, unknown>;
  delete raw.sig;
  return raw;
}

/** The seal around a message, signed by `sender`; `change` alters it after signing. */
async function seal(rumor: Record<string, unknown>, change: (s: Raw) => Raw = (s) => s, kind = 13): Promise<Raw> {
  const event = new NDKEvent(undefined, { kind, content: await sender.encrypt(to(recipient), JSON.stringify(rumor), "nip44"), created_at: now(), tags: [], pubkey: sender.pubkey } as never);
  await event.sign(sender);
  return change(event.rawEvent() as Raw);
}

/** The gift wrap around a seal, from a key made for it. */
async function wrap(sealed: Raw): Promise<NDKEvent> {
  const ephemeral = NDKPrivateKeySigner.generate();
  const event = new NDKEvent(new NDK(), { kind: 1059, content: await ephemeral.encrypt(to(recipient), JSON.stringify(sealed), "nip44"), created_at: now(), tags: [["p", recipient.pubkey]], pubkey: ephemeral.pubkey } as never);
  await event.sign(ephemeral);
  return event;
}

describe("openGiftWrap", () => {
  it("gives the message inside, from the seal's author", async () => {
    const rumor = await openGiftWrap(await wrap(await seal(message(sender.pubkey, "hi there"))), recipient);
    expect(rumor.kind).toBe(14);
    expect(rumor.content).toBe("hi there");
    expect(rumor.pubkey).toBe(sender.pubkey);
  });

  it("refuses a seal whose signature does not hold", async () => {
    const sealed = await seal(message(sender.pubkey), (s) => ({ ...s, sig: "0".repeat(128) }));
    await expect(openGiftWrap(await wrap(sealed), recipient)).rejects.toThrow(InvalidGiftWrap);
  });

  it("refuses a seal whose id does not match it", async () => {
    const sealed = await seal(message(sender.pubkey), (s) => ({ ...s, id: "ab".repeat(32) }));
    await expect(openGiftWrap(await wrap(sealed), recipient)).rejects.toThrow(/not signed by its author/);
  });

  it("refuses a seal that was changed after it was signed", async () => {
    const sealed = await seal(message(sender.pubkey), (s) => ({ ...s, created_at: s.created_at + 1 }));
    await expect(openGiftWrap(await wrap(sealed), recipient)).rejects.toThrow(/not signed by its author/);
  });

  it("refuses a message in someone else's name", async () => {
    const someoneElse = NDKPrivateKeySigner.generate();
    const sealed = await seal(message(someoneElse.pubkey));
    await expect(openGiftWrap(await wrap(sealed), recipient)).rejects.toThrow(InvalidGiftWrap);
  });

  it("refuses a seal that is not a kind 13", async () => {
    const sealed = await seal(message(sender.pubkey), (s) => s, 1);
    await expect(openGiftWrap(await wrap(sealed), recipient)).rejects.toThrow(InvalidGiftWrap);
  });

  it("refuses a message that is not an event", async () => {
    const shapes: Record<string, unknown>[] = [
      { tags: "sample" },
      { tags: [["p", 5]] },
      { content: { a: 1 } },
      { created_at: "today" },
      { created_at: 1.5 },
      { kind: -1 },
      { pubkey: sender.pubkey.toUpperCase() },
    ];
    for (const shape of shapes) {
      const sealed = await seal({ ...message(sender.pubkey), ...shape });
      await expect(openGiftWrap(await wrap(sealed), recipient), JSON.stringify(shape)).rejects.toThrow(InvalidGiftWrap);
    }
  });

  it("gives a message the id its content makes, and no signature", async () => {
    const original = message(sender.pubkey, "one");
    const opened = await openGiftWrap(await wrap(await seal({ ...original, id: "ab".repeat(32), sig: "cd".repeat(64) })), recipient);
    expect(opened.id).toBe(original.id);
    expect(opened.sig).toBeFalsy();
    const other = await openGiftWrap(await wrap(await seal({ ...message(sender.pubkey, "two"), id: "ab".repeat(32) })), recipient);
    expect(other.id).not.toBe(opened.id);
  });

  it("refuses a wrap that holds no event", async () => {
    const ephemeral = NDKPrivateKeySigner.generate();
    const event = new NDKEvent(new NDK(), { kind: 1059, content: await ephemeral.encrypt(to(recipient), "not json", "nip44"), created_at: now(), tags: [["p", recipient.pubkey]], pubkey: ephemeral.pubkey } as never);
    await event.sign(ephemeral);
    await expect(openGiftWrap(event, recipient)).rejects.toThrow(InvalidGiftWrap);
  });

  it("passes on the signer's own error when the wrap cannot be decrypted, as a signer problem", async () => {
    const stranger = NDKPrivateKeySigner.generate();
    const failure = await openGiftWrap(await wrap(await seal(message(sender.pubkey))), stranger).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(InvalidGiftWrap);
  });
});
