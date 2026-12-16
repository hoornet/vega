import type { NDKEvent, NDKSigner } from "@nostr-dev-kit/ndk";
import { getNDK, refuseAssistantInvocation } from "./core";

/**
 * The key in hand, when it is `pubkey`'s. Null when there is none, or when it
 * is another account's: a sign-in that failed halfway leaves its key behind,
 * and an account can change while something waits (see the relay AUTH rule).
 *
 * Sign with what this returns, not with `ndk.signer` read again: the key that
 * was checked has to be the key that signs.
 */
export async function signerFor(pubkey: string): Promise<NDKSigner | null> {
  const signer = getNDK().signer;
  return signer && (await signer.user()).pubkey === pubkey ? signer : null;
}

/**
 * Sign `event` as `pubkey` with `signer` (the one `signerFor` gave), and make
 * sure it was. A remote signer can answer with no signature, and an unsigned
 * event is signed again on its way out with whatever key NDK holds by then,
 * which may be another account's: that account's signer would be shown this
 * account's list.
 */
export async function signAs(event: NDKEvent, signer: NDKSigner, pubkey: string): Promise<void> {
  refuseAssistantInvocation(event);
  await event.sign(signer);
  if (!event.sig || event.pubkey !== pubkey) throw new Error("The signer did not sign this as the account");
}
