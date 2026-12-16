import type { NDKSigner } from "@nostr-dev-kit/ndk";
import { getNDK } from "./core";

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
