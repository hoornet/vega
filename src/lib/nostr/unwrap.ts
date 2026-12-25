// Opening a NIP-59 gift wrap: the wrap holds a seal, the seal holds the
// message.

import { NDKEvent, NDKUser, type NDKSigner, type NostrEvent } from "@nostr-dev-kit/ndk";
import { isSignedByItsAuthor } from "./authentic";

/**
 * A gift wrap that opened but did not hold a valid message. Not a signer
 * problem: asking the signer again, or with more permissions, cannot change it.
 */
export class InvalidGiftWrap extends Error {}

const HEX_64 = /^[0-9a-f]{64}$/;

/** A message as NIP-59 has it: an event with no signature, whose fields are of the types NIP-01 gives them. */
function isMessage(value: NostrEvent): boolean {
  return typeof value.kind === "number" && Number.isSafeInteger(value.kind) && value.kind >= 0
    && typeof value.created_at === "number" && Number.isSafeInteger(value.created_at) && value.created_at >= 0
    && typeof value.pubkey === "string" && HEX_64.test(value.pubkey)
    && typeof value.content === "string"
    && Array.isArray(value.tags) && value.tags.every((tag) => Array.isArray(tag) && tag.every((part) => typeof part === "string"));
}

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
 * The message inside a gift wrap: decrypted with NIP-44, the seal a kind 13
 * signed by its author, and the message an event from the seal's author. Its
 * id is worked out here from what it says, as NIP-01 has it, and it carries
 * no signature. Throws the signer's own error when decryption fails, and
 * `InvalidGiftWrap` when what it decrypted is not valid.
 */
export async function openGiftWrap(wrap: NDKEvent, signer: NDKSigner): Promise<NDKEvent> {
  const seal = parse(await signer.decrypt(new NDKUser({ pubkey: wrap.pubkey }), wrap.content, "nip44"));
  if (seal.kind !== 13) throw new InvalidGiftWrap("A gift wrap held something that is not a seal");
  if (!isSignedByItsAuthor(seal)) throw new InvalidGiftWrap("A gift wrap's seal is not signed by its author");
  const rumor = parse(await signer.decrypt(new NDKUser({ pubkey: seal.pubkey }), seal.content, "nip44"));
  if (!isMessage(rumor)) throw new InvalidGiftWrap("A gift wrap's message is not an event");
  if (rumor.pubkey !== seal.pubkey) throw new InvalidGiftWrap("A gift wrap's message is not from the seal's author");
  const { pubkey, created_at, kind, tags, content } = rumor;
  const message = new NDKEvent(wrap.ndk, { pubkey, created_at, kind, tags, content });
  message.id = message.getEventHash();
  return message;
}
