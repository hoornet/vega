import { fetchWithProxy as fetch } from "./proxy";
import { getNDK, nip98PostAuth } from "./nostr";
import { uploadToBlossom, signedInTime, plainAddress, NotSignedError, REDIRECTS } from "./blossom";
import { shortJson } from "./shortJson";
import { currentAccount, stillAccount } from "./currentAccount";
import { serversForUpload, stillListed, builtInMayTake } from "../stores/mediaServers";
import { useToastStore } from "../stores/toast";
import { clipText, endSentence } from "./utils";

interface UploadService {
  url: string;
  field: string; // multipart field name expected by the service
}

const UPLOAD_SERVICES: UploadService[] = [
  { url: "https://nostr.build/api/v2/nip96/upload", field: "file" },
  { url: "https://files.sovbit.host/api/v2/media", field: "file" },
  { url: "https://nostrimg.com/api/upload", field: "file" },
];

/** Where files go for an account with no server of its own, in the order they are tried. */
export const BUILT_IN_HOSTS = UPLOAD_SERVICES.map((s) => new URL(s.url).hostname);

// `Uint8Array<ArrayBuffer>` rather than a bare `Uint8Array` throughout this file:
// since TS 5.7 the bare form means `Uint8Array<ArrayBufferLike>`, and ArrayBufferLike
// admits SharedArrayBuffer, which `BufferSource` and `BodyInit` reject. TypeScript 7
// enforces that. Every buffer here is built with `new Uint8Array(...)` and is never
// shared-backed, so naming the concrete buffer type is a correction, not a cast.

/**
 * Upload an image file and return its address: see `uploadBytes`.
 * Uses Tauri's HTTP plugin to bypass WebView CORS/fetch restrictions.
 *
 * Clipboard-pasted images sometimes arrive as File objects that Tauri's
 * HTTP plugin can't serialize correctly, so we read the bytes ourselves
 * and build a proper Blob with the correct MIME type.
 *
 * `account` for a caller that opened a file picker: who was signed in then.
 */
export async function uploadImage(file: File, account = currentAccount()): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  return uploadBytes(bytes, file.name || "image.png", file.type || "image/png", account);
}

/**
 * Build multipart/form-data body manually as Uint8Array.
 * WebKitGTK on Linux/Wayland can't serialize FormData with Blob objects
 * through Tauri's HTTP plugin, so we construct the raw bytes ourselves.
 */
function buildMultipart(fieldName: string, data: Uint8Array<ArrayBuffer>, fileName: string, mimeType: string): { body: Uint8Array<ArrayBuffer>; contentType: string } {
  const boundary = "----VegaUpload" + Math.random().toString(36).slice(2);
  const encoder = new TextEncoder();
  // A quote or a line break in a file's name would end the header it stands in.
  const name = fileName.replace(/["\\\r\n]/g, "_");

  const header = encoder.encode(
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="${fieldName}"; filename="${name}"\r\n` +
    `Content-Type: ${mimeType}\r\n\r\n`
  );
  const footer = encoder.encode(`\r\n--${boundary}--\r\n`);

  const body = new Uint8Array(header.length + data.length + footer.length);
  body.set(header, 0);
  body.set(data, header.length);
  body.set(footer, header.length + data.length);

  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

/** The type a file's name says it has, for a caller that only knew "some file": a Blossom server may refuse that, or store it without an ending. */
const TYPES: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", avif: "image/avif",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", ogg: "video/ogg",
};
function typeOf(fileName: string, mimeType: string): string {
  if (mimeType && mimeType !== "application/octet-stream") return mimeType;
  return TYPES[fileName.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";
}

const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The built-in services may not have the file: the sentence for the user, as it stands. */
class NotAllowedError extends Error {}

/** Wherever the upload had got to when the account changed, this is true. */
const CHANGED = "The account changed during the upload, so the file was not attached.";

/**
 * Upload raw bytes and return the file's address.
 *
 * To the account's own Blossom servers when it has any, the preferred one
 * first. The built-in services get the file only when the account has no
 * server, or when the user allowed it (Settings, Media uploads): a file that
 * failed to reach someone's own server must never turn up at a service they
 * did not choose. When the file ends up anywhere but at the preferred
 * server, a toast says where.
 *
 * `account` is who was signed in when the file was chosen, read before the
 * first wait. The file is sent to that account's servers and signed with its
 * key, or not at all: an upload can take minutes, and another account can be
 * signed in by then.
 */
export async function uploadBytes(bytes: Uint8Array<ArrayBuffer>, fileName: string, mimeType: string, account: string | null): Promise<string> {
  const type = typeOf(fileName, mimeType);
  const sameAccount = () => { if (!stillAccount(account)) throw new Error(CHANGED); };
  sameAccount();
  const own = await serversForUpload(account);
  const refused: string[] = [];

  for (const server of own) {
    if (account === null) break; // nobody signed in has no list
    const mayStill = () => {
      sameAccount();
      if (!stillListed(account, server)) throw new Error("it was removed from your list");
      if (server.skipped) throw new Error(server.skipped);
    };
    let url: string;
    try {
      mayStill();
      url = await uploadToBlossom(account, server, bytes, fileName, type, mayStill);
    } catch (err) {
      sameAccount();
      if (err instanceof NotSignedError) throw notSigned(server.host, err);
      refused.push(`${server.host}: ${reason(err)}`);
      continue;
    }
    sameAccount();
    sayWhereItWent(refused, server.host);
    return url;
  }

  const ownRefused = [...refused];
  const mayStill = () => {
    sameAccount();
    if (builtInMayTake(account, own.length > 0)) return;
    if (own.length === 0) throw new NotAllowedError("Nothing was uploaded: your media servers changed meanwhile. Try again.");
    throw new NotAllowedError(`${own.length === 1 ? "Your media server did not take the file" : "None of your media servers took the file"}, and it was not sent anywhere else. ${endSentence(ownRefused.join("; "))}`);
  };
  for (const service of UPLOAD_SERVICES) {
    const host = new URL(service.url).hostname;
    let url: string;
    try {
      mayStill();
      url = await uploadToBuiltIn(service, bytes, fileName, type, account, mayStill);
    } catch (err) {
      sameAccount();
      if (err instanceof NotAllowedError) throw err;
      if (err instanceof NotSignedError) throw notSigned(host, err);
      refused.push(`${host}: ${clipText(reason(err), 140)}`);
      continue;
    }
    sameAccount();
    sayWhereItWent(ownRefused, host);
    return url;
  }
  throw new Error(`No media service took the file. ${endSentence(refused.join("; "))}`);
}

/** Refused by the user or their signer, or no answer: no other server is asked, since that would only ask the signer again. */
const notSigned = (host: string, err: Error): Error =>
  new Error(`Nothing was uploaded: the upload to ${host} was not signed${err.message ? ` (${clipText(err.message, 140)})` : ""}.`);

/** The file is not where it was meant to go first: say so, once, or the user finds out from the address in the note. */
function sayWhereItWent(refused: string[], host: string): void {
  if (refused.length === 0) return;
  useToastStore.getState().addToast(`The file went to ${host}. ${endSentence(refused.join("; "))}`, "warning", { key: "upload:elsewhere" });
}

/** One of the services Vega knows by itself, with NIP-98 auth. Gives the file's address there, or rejects with why not. `mayStill` as for `uploadToBlossom`. */
async function uploadToBuiltIn(service: UploadService, bytes: Uint8Array<ArrayBuffer>, fileName: string, mimeType: string, account: string | null, mayStill: () => void): Promise<string> {
  const { body, contentType } = buildMultipart(service.field, bytes, fileName, mimeType);
  const headers: Record<string, string> = { "Content-Type": contentType };
  // Without a key the file goes without a signature: some services take one from anybody.
  if (account && getNDK().signer) headers["Authorization"] = await signedInTime(nip98PostAuth(account, service.url, body));
  mayStill();

  const resp = await fetch(service.url, { method: "POST", body, headers, maxRedirections: 0 });
  if (resp.status >= 300 && resp.status < 400) throw new Error(REDIRECTS);
  if (!resp.ok) throw new Error(`it answered with an error (${resp.status})`);

  const data = (await shortJson(resp)) as UploadAnswer | null;
  const tags = data?.nip94_event?.tags; // the NIP-96 answer
  const address = (Array.isArray(tags) ? tags.find((t) => Array.isArray(t) && t[0] === "url")?.[1] : undefined)
    ?? (data?.status === "success" ? data.data?.[0]?.url : undefined) // nostr.build's older one
    ?? data?.url;
  const url = plainAddress(address);
  if (!url) throw new Error("its answer holds no address");
  return url.href;
}

/** What a built-in service may answer. From outside, so nothing in it is sure to be there. */
interface UploadAnswer {
  nip94_event?: { tags?: unknown[][] };
  status?: unknown;
  data?: { url?: unknown }[];
  url?: unknown;
}

/** What to show beside the box when an upload failed. The message is already a sentence; `${err}` would put "Error: " before it. */
export function uploadProblem(err: unknown): string {
  const said = reason(err).trim();
  return said ? endSentence(said) : "The upload failed.";
}
