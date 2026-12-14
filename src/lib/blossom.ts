import { fetchWithProxy } from "./proxy";
import { blossomUploadAuth } from "./nostr";
import { clipText } from "./utils";
import { withinTime } from "./timeLimit";
import { shortJson } from "./shortJson";
import type { MediaServer } from "./mediaServers";

// Uploading one file to one Blossom server (BUD-02 `PUT /upload`).
//
// The file goes to the server named and to nobody else: a redirect is not
// followed, because it would hand the file to a host the user did not pick.
// What the server answers is checked before its address goes into a note.

/** A server that cannot be connected to must not hold the compose box for minutes. */
const CONNECT_TIMEOUT_MS = 15_000;
/** One that takes the connection and then says nothing is given up as well: after a minute, and the time the file takes on a very slow line (25 KB a second). */
const sendingLimit = (bytes: number) => 60_000 + bytes / 25;
/** A remote signer may be waiting for someone to approve on their phone. */
const SIGN_TIMEOUT_MS = 120_000;
/** A server's own words, in a sentence of ours. */
const MAX_REASON = 140;

/** The upload was not signed: refused, timed out, or no key. Asking another server would only ask the signer again. */
export class NotSignedError extends Error {}

/** A signed header for an upload, or a NotSignedError: refused, no key, or nobody answered. */
export async function signedInTime(auth: Promise<string>): Promise<string> {
  try {
    return await withinTime(auth, SIGN_TIMEOUT_MS, "your signer did not answer");
  } catch (err) {
    throw new NotSignedError(err instanceof Error ? err.message : String(err ?? ""));
  }
}

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "image/avif": "avif", "image/bmp": "bmp",
  "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "video/ogg": "ogg",
  "audio/mpeg": "mp3", "audio/ogg": "ogg", "audio/wav": "wav", "audio/flac": "flac", "audio/mp4": "m4a", "audio/aac": "aac",
};

/** The ending the file's address needs: Vega and other clients tell a picture from a link by it. */
export function extensionFor(fileName: string, mimeType: string): string {
  const known = EXTENSIONS[mimeType.split(";")[0].trim().toLowerCase()];
  if (known) return known;
  return /\.([a-z0-9]{1,5})$/i.exec(fileName)?.[1].toLowerCase() ?? "";
}

/** Why a server that answers with a redirect did not take the file. Followed, it would hand the file to a host nobody picked. */
export const REDIRECTS = "it redirects uploads to another address, which Vega does not follow";

/** An address from a server's answer, when it can go into a note or an article as it stands: https, and nothing in it that would end it early or bring words along. */
export function plainAddress(answered: unknown): URL | null {
  if (typeof answered !== "string" || /[\s<>"')\]]/.test(answered)) return null;
  try {
    const url = new URL(answered);
    return url.protocol === "https:" && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

/**
 * The address to put in the note. The server's own, when it is an https one
 * that names this file and has an ending. Otherwise the one every Blossom
 * server answers at, with the ending added (BUD-01): servers behind a proxy
 * have said `http://`, and older ones leave the ending out.
 */
export function blobAddress(answered: unknown, server: MediaServer, sha256: string, extension: string): string {
  const plain = `${server.url}/${sha256}${extension ? `.${extension}` : ""}`;
  const url = plainAddress(answered);
  if (!url || url.search || url.hash) return plain;
  const ending = new RegExp(`${sha256}\\.([a-z0-9]{1,5})$`, "i").exec(url.pathname)?.[1].toLowerCase();
  if (!ending || (ending === "bin" && extension)) return plain;
  return url.href;
}

/** A server that took the connection, and perhaps the file, and did not answer. */
class NoAnswerError extends Error {}

/** Send a file to the address named: to no other, and not for ever. */
export async function sendFile(url: string, init: { method: "PUT" | "POST"; headers: Record<string, string>; body: Uint8Array<ArrayBuffer> }): Promise<Response> {
  const given = new AbortController();
  const clock = setTimeout(() => given.abort(), sendingLimit(init.body.length));
  try {
    return await fetchWithProxy(url, { ...init, maxRedirections: 0, connectTimeout: CONNECT_TIMEOUT_MS, signal: given.signal });
  } catch (err) {
    throw given.signal.aborted ? new NoAnswerError("it did not answer in time") : err;
  } finally {
    clearTimeout(clock);
  }
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Why a server said no, for after "cdn.example.com: ". Its own reason is text from outside: one line, and not a long one. */
function refusal(resp: Response): string {
  if (resp.status >= 300 && resp.status < 400) return REDIRECTS;
  // eslint-disable-next-line no-control-regex
  const said = (resp.headers.get("X-Reason") ?? "").replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
  if (said) return `it answered "${clipText(said, MAX_REASON)}" (${resp.status})`;
  switch (resp.status) {
    case 401: case 403: return `it does not accept uploads from this account (${resp.status})`;
    case 402: return "it wants to be paid first (402)";
    case 404: case 405: return `it is not a Blossom server that takes uploads (${resp.status})`;
    case 413: return "the file is too large for it (413)";
    case 415: return "it does not take this kind of file (415)";
    default: return `it answered with an error (${resp.status})`;
  }
}

/**
 * Upload `bytes` to `server` for `account` and give the file's address there.
 * Rejects with the reason, worded to follow "cdn.example.com: ". `mayStill`
 * is called right before the file leaves, and throws when it must not: the
 * signature can have waited two minutes for someone to approve it.
 */
export async function uploadToBlossom(account: string, server: MediaServer, bytes: Uint8Array<ArrayBuffer>, fileName: string, mimeType: string, mayStill: () => void): Promise<string> {
  const sha256 = await sha256Hex(bytes);
  // The host without its port: a `server` tag is a domain name (BUD-11).
  const authorization = await signedInTime(blossomUploadAuth(account, new URL(server.url).hostname, sha256));
  mayStill();

  let resp: Response;
  try {
    resp = await sendFile(`${server.url}/upload`, {
      method: "PUT",
      body: bytes,
      headers: { Authorization: authorization, "Content-Type": mimeType, "X-SHA-256": sha256 },
    });
  } catch (err) {
    if (err instanceof NoAnswerError) throw err;
    // "error sending request for url (…)" is all the plugin says of most failures to connect: the address again, and no reason.
    const said = (err instanceof Error ? err.message : String(err)).replace(/^error sending request( for url \(\S*\))?/, "").trim();
    throw new Error(`it could not be reached${said ? ` (${clipText(said, MAX_REASON)})` : ""}`);
  }
  if (!resp.ok) throw new Error(refusal(resp));

  let answer: unknown;
  try { answer = await shortJson(resp); } catch { throw new Error("its answer could not be read, so it may not be a Blossom server"); }
  const { url, sha256: stored } = (typeof answer === "object" && answer !== null ? answer : {}) as { url?: unknown; sha256?: unknown };
  if (typeof stored !== "string") throw new Error("its answer does not say what it stored, so it may not be a Blossom server");
  // A server must keep the file as it was sent (BUD-02). One that kept something else is not holding what the user attached.
  if (stored.toLowerCase() !== sha256) throw new Error("it stored a different file from the one sent");
  return blobAddress(url, server, sha256, extensionFor(fileName, mimeType));
}
