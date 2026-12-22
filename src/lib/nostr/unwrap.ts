// Opening a NIP-59 gift wrap: the wrap holds a seal, the seal holds the
// message.

import { NDKEvent, NDKUser, type NDKSigner, type NostrEvent } from "@nostr-dev-kit/ndk";
import { isSignedByItsAuthor } from "./authentic";

/**
 * A gift wrap that opened but did not hold a valid message. Not a signer
 * problem: asking the signer again, or with more permissions, cannot change it.
 */
export class InvalidGiftWrap extends Error {}

function parse(json: string): NostrEvent {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new InvalidGiftWrap("A gift wrap held something that is not an event");
  }
  if (!value || typeof value !== "object") throw new InvalidGiftWrap("A gift wrap held something that is not an event");
  return value as NostrEvent;
}

/**
 * The message inside a gift wrap: decrypted with NIP-44, the seal signed by
 * its author, and the message from the seal's author. Throws the signer's own
 * error when decryption fails, and `InvalidGiftWrap` when what it decrypted is
 * not valid.
 */
export async function openGiftWrap(wrap: NDKEvent, signer: NDKSigner): Promise<NDKEvent> {
  const seal = parse(await signer.decrypt(new NDKUser({ pubkey: wrap.pubkey }), wrap.content, "nip44"));
  if (!isSignedByItsAuthor(seal)) throw new InvalidGiftWrap("A gift wrap's seal is not signed by its author");
  const rumor = parse(await signer.decrypt(new NDKUser({ pubkey: seal.pubkey }), seal.content, "nip44"));
  if (rumor.pubkey !== seal.pubkey) throw new InvalidGiftWrap("A gift wrap's message is not from the seal's author");
  return new NDKEvent(wrap.ndk, rumor);
}
