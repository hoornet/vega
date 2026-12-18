import { NDKEvent, type NDKKind } from "@nostr-dev-kit/ndk";
import { getNDK } from "./core";
import { signerFor, signAs } from "./signer";

// The signed headers that let a media server take one file: Blossom's
// (BUD-11) and, for the built-in services, NIP-98. Each names the account the
// file is uploaded for and is signed with that account's key or not at all,
// and a signer that answers with no signature gives no header (`signAs`), as
// for the lists: the upload then stops, as for a refusal.

/** Blossom's authorization event (BUD-11). */
const UPLOAD_AUTH_KIND = 24242;
const HTTP_AUTH_KIND = 27235;
/** Servers refuse a token from the future, and a computer's clock can run ahead. */
const CLOCK_SLACK_S = 60;
/** Long enough for a large video on a slow line: a server may check the token when the upload ends. */
const VALID_FOR_S = 60 * 60;

const now = () => Math.floor(Date.now() / 1000);

async function signed(account: string, kind: number, created_at: number, content: string, tags: string[][]) {
  const signer = await signerFor(account);
  if (!signer) throw new Error("Vega does not have this account's key");
  const event = new NDKEvent(getNDK());
  event.kind = kind as NDKKind;
  event.created_at = created_at;
  event.content = content;
  event.tags = tags;
  await signAs(event, signer, account);
  return event.rawEvent();
}

/**
 * The `Authorization` header that lets one server store one file. It names
 * the server and the file's hash, so a server that kept it could not use it
 * for another file or anywhere else.
 *
 * BUD-11 asks for URL-safe base64 without padding. Servers written before it
 * read the ordinary alphabet, and some insist on the padding. Of plain ASCII
 * only `>`, `?` and `~` can come out as one of the characters the two
 * alphabets write differently, and the event has none of them. Spaces after
 * the JSON, up to a multiple of three bytes, then make one text that is right
 * in both.
 */
export async function blossomUploadAuth(account: string, host: string, sha256: string): Promise<string> {
  const at = now();
  const { id, pubkey, created_at, kind, tags, content, sig } = await signed(account, UPLOAD_AUTH_KIND, at - CLOCK_SLACK_S, "Upload a file", [
    ["t", "upload"],
    ["x", sha256],
    ["server", host],
    ["expiration", String(at + VALID_FOR_S)],
  ]);
  const json = JSON.stringify({ id, pubkey, created_at, kind, tags, content, sig });
  return `Nostr ${btoa(json + " ".repeat((3 - (json.length % 3)) % 3))}`;
}

/** The NIP-98 `Authorization` header for one POST of `body` to `url`. */
export async function nip98PostAuth(account: string, url: string, body: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
  const payload = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
  const event = await signed(account, HTTP_AUTH_KIND, now(), "", [["u", url], ["method", "POST"], ["payload", payload]]);
  return `Nostr ${btoa(JSON.stringify(event))}`;
}
