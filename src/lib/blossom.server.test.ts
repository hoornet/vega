// @vitest-environment node
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { verifyEvent, type NostrEvent } from "nostr-tools";
import NDK, { NDKPrivateKeySigner } from "@nostr-dev-kit/ndk";

// One upload over real HTTP to a server that does what BUD-02 and BUD-11 ask
// of it and nothing more lenient, with a real key. Only the Tauri plugin is
// replaced, by Node's fetch with the same two options.

const ndk = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("./nostr/core", () => ({ getNDK: () => ndk.current, refuseAssistantInvocation: () => {} }));
vi.mock("./nostr", () => import("./nostr/uploadAuth"));
const broken = vi.hoisted(() => ({ with: null as unknown }));
vi.mock("./proxy", () => ({
  fetchWithProxy: async (url: string, { maxRedirections, connectTimeout: _connect, ...init }: RequestInit & { maxRedirections?: number; connectTimeout?: number }) => {
    if (broken.with) throw broken.with;
    return fetch(url, { ...init, redirect: maxRedirections === 0 ? "manual" : "follow" });
  },
}));

import { uploadToBlossom as uploadTo, blobAddress, extensionFor, NotSignedError } from "./blossom";
import type { MediaServer } from "./mediaServers";

// What this test uses of Node, whose types the project does not have.
interface HttpRequest { method?: string; url?: string; headers: Record<string, string | undefined>; on(event: string, done: (chunk: Uint8Array) => void): void }
interface HttpResponse { writeHead(status: number, headers?: Record<string, string>): void; write(chunk: string, more: () => void): void; end(body: string): void; on(event: "close", done: () => void): void }
interface HttpServer { listen(port: number, host: string, done: () => void): void; address(): { port: number }; close(done: () => void): void }

const sha256 = async (bytes: Uint8Array<ArrayBuffer>) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
const file = new TextEncoder().encode("a picture, as far as this test is concerned");
const hash = await sha256(file);

interface Request { method?: string; url?: string; headers: Record<string, string | undefined>; body: Uint8Array<ArrayBuffer> }
let requests: Request[] = [];
let answer: (r: Request) => { status: number; headers?: Record<string, string>; body?: unknown; endless?: boolean; silent?: boolean };
/** Bytes written to an answer that has no end, until the other side hangs up. */
let poured = 0;
let hungUp: Promise<void>;
let http: HttpServer;
let server: MediaServer;
let me: string;
const last = () => requests[requests.length - 1];
const uploadToBlossom = (account: string, to: MediaServer, bytes: Uint8Array<ArrayBuffer>, name: string, type: string, mayStill = () => {}) => uploadTo(account, to, bytes, name, type, mayStill);

/** What BUD-11 tells a server to check, with the token read in the alphabet given and nothing forgiven. */
async function tokenProblem(r: Pick<Request, "headers" | "body">, alphabet: "base64" | "base64url", host: string): Promise<string | null> {
  const [scheme, token] = (r.headers.authorization ?? "").split(" ");
  if (scheme !== "Nostr" || !token) return "no token";
  if (token.length % 4 !== 0) return "a strict base64 reader wants padding";
  if (alphabet === "base64url" ? /[+/=]/.test(token) : /[-_]/.test(token)) return `not ${alphabet}`;
  const event = JSON.parse(atob(token)) as NostrEvent;
  const tag = (name: string) => event.tags.filter((t) => t[0] === name).map((t) => t[1]);
  const now = Date.now() / 1000;
  if (!verifyEvent(event)) return "bad signature";
  if (event.kind !== 24242) return "kind";
  if (event.created_at >= now) return "from the future";
  if (!(Number(tag("expiration")[0]) > now)) return "expired";
  if (tag("t").join() !== "upload") return "verb";
  if (!event.content) return "no words for the user";
  if (tag("server").join() !== host) return "another server's token";
  if (!tag("x").includes(await sha256(r.body))) return "another file's token";
  return null;
}

const descriptor = (over: Record<string, unknown> = {}) => ({ url: `https://cdn.example.com/${hash}.png`, sha256: hash, size: file.length, type: "image/png", uploaded: 1, ...over });

beforeAll(async () => {
  const httpModule = "node:http";
  const { createServer } = (await import(/* @vite-ignore */ httpModule)) as { createServer(handle: (req: HttpRequest, res: HttpResponse) => void): HttpServer };
  http = createServer((req, res) => {
    const body: number[] = [];
    req.on("data", (chunk) => body.push(...chunk));
    req.on("end", () => {
      const r = { method: req.method, url: req.url, headers: req.headers, body: new Uint8Array(body) };
      requests.push(r);
      const a = answer(r);
      if (a.silent) { hungUp = new Promise((resolve) => res.on("close", () => resolve())); return; }
      res.writeHead(a.status, a.headers);
      if (a.endless) {
        let open = true;
        hungUp = new Promise((resolve) => res.on("close", () => { open = false; resolve(); }));
        const pour = () => { if (open) { poured += 1024; res.write(" ".repeat(1024), () => setTimeout(pour, 0)); } };
        pour();
        return;
      }
      res.end(typeof a.body === "string" ? a.body : JSON.stringify(a.body ?? {}));
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address();
  server = { url: `http://127.0.0.1:${port}`, host: `127.0.0.1:${port}`, skipped: null };
});
afterAll(() => new Promise<void>((resolve) => http.close(resolve)));
beforeEach(() => {
  requests = [];
  answer = () => ({ status: 201, body: descriptor() });
  const signer = NDKPrivateKeySigner.generate();
  me = signer.pubkey;
  ndk.current = new NDK({ explicitRelayUrls: [], signer });
});

/** This account's key, as a remote signer that answers with no signature. */
const unsigned = () => {
  const silent = Object.create((ndk.current as NDK).signer!) as NDKPrivateKeySigner;
  silent.sign = async () => "";
  return silent;
};

describe("uploadToBlossom", () => {
  it("sends the file as it is, with a token a strict server takes in either base64 alphabet", async () => {
    await expect(uploadToBlossom(me, server, file, "cat.png", "image/png")).resolves.toBe(`https://cdn.example.com/${hash}.png`);
    const r = last();
    expect([r.method, r.url]).toEqual(["PUT", "/upload"]);
    expect(Array.from(r.body)).toEqual(Array.from(file));
    expect(r.headers["content-type"]).toBe("image/png");
    expect(r.headers["x-sha-256"]).toBe(hash);
    expect(r.headers["content-length"]).toBe(String(file.length));
    expect(await tokenProblem(r, "base64url", "127.0.0.1")).toBeNull();
    expect(await tokenProblem(r, "base64", "127.0.0.1")).toBeNull();
  });

  // The token's length follows the host's, and with it what a plain encoding would leave over for "=".
  it("makes a token both alphabets read, whatever the length of the server's name", async () => {
    const { blossomUploadAuth } = await import("./nostr/uploadAuth");
    for (const host of ["a.example", "ab.example", "abc.example", "abcd.example", "xn--e1afmkfd.xn--p1ai"]) {
      const r = { headers: { authorization: await blossomUploadAuth(me, host, hash) }, body: file };
      expect(await tokenProblem(r, "base64url", host), host).toBeNull();
      expect(await tokenProblem(r, "base64", host), host).toBeNull();
      expect(await tokenProblem(r, "base64", "other.example")).toBe("another server's token");
    }
  });

  it("takes a file the server already had", async () => {
    answer = () => ({ status: 200, body: descriptor() });
    await expect(uploadToBlossom(me, server, file, "cat.png", "image/png")).resolves.toContain(hash);
  });

  it("does not follow a redirect: the file would go to a host nobody picked", async () => {
    const elsewhere = `${server.url}/elsewhere`;
    answer = (r) => (r.url === "/upload" ? { status: 307, headers: { Location: elsewhere } } : { status: 201, body: descriptor() });
    await expect(uploadToBlossom(me, server, file, "cat.png", "image/png")).rejects.toThrow(/redirects uploads/);
    expect(requests.map((r) => r.url)).toEqual(["/upload"]);
  });

  it("passes on the server's reason, on one line and not at any length", async () => {
    answer = () => ({ status: 413, headers: { "X-Reason": "File too large.\tMax allowed size is 100MB." } });
    await expect(uploadToBlossom(me, server, file, "cat.png", "image/png")).rejects.toThrow('it answered "File too large. Max allowed size is 100MB." (413)');
    answer = () => ({ status: 400, headers: { "X-Reason": "x".repeat(5000) } });
    await expect(uploadToBlossom(me, server, file, "cat.png", "image/png")).rejects.toThrow(/^it answered "x{139}…" \(400\)$/);
  });

  it("has words of its own for the usual refusals", async () => {
    for (const [status, words] of [[401, /does not accept uploads from this account/], [403, /this account/], [402, /paid/], [404, /not a Blossom server/], [413, /too large/], [415, /kind of file/], [500, /error \(500\)/]] as const) {
      answer = () => ({ status });
      await expect(uploadToBlossom(me, server, file, "cat.png", "image/png")).rejects.toThrow(words);
    }
  });

  it("does not take a web page, or an answer about another file, for an upload", async () => {
    answer = () => ({ status: 200, body: "<html>welcome</html>" });
    await expect(uploadToBlossom(me, server, file, "cat.png", "image/png")).rejects.toThrow(/may not be a Blossom server/);
    answer = () => ({ status: 200, body: { ok: true } });
    await expect(uploadToBlossom(me, server, file, "cat.png", "image/png")).rejects.toThrow(/may not be a Blossom server/);
    answer = () => ({ status: 200, body: "null" });
    await expect(uploadToBlossom(me, server, file, "cat.png", "image/png")).rejects.toThrow(/may not be a Blossom server/);
    answer = () => ({ status: 201, body: descriptor({ sha256: "0".repeat(64) }) });
    await expect(uploadToBlossom(me, server, file, "cat.png", "image/png")).rejects.toThrow(/different file/);
  });

  it("says so when nobody is there", async () => {
    const closed = { url: "http://127.0.0.1:9", host: "127.0.0.1:9", skipped: null };
    await expect(uploadToBlossom(me, closed, file, "cat.png", "image/png")).rejects.toThrow(/could not be reached/);
    // What the Tauri plugin rejects with: a string, and for most failures only the address again.
    broken.with = "error sending request for url (https://media.example.com/upload)";
    await expect(uploadToBlossom(me, server, file, "cat.png", "image/png")).rejects.toThrow(/^it could not be reached$/);
    broken.with = "url not allowed on the configured scope: https://x";
    await expect(uploadToBlossom(me, server, file, "cat.png", "image/png")).rejects.toThrow("it could not be reached (url not allowed on the configured scope: https://x)");
    broken.with = null;
  });

  it("hangs up on a server that takes the file and never answers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      answer = () => ({ status: 200, silent: true });
      const done = expect(uploadToBlossom(me, server, file, "cat.png", "image/png")).rejects.toThrow(/^it did not answer in time$/);
      await vi.waitUntil(() => requests.length === 1);
      vi.advanceTimersByTime(61_000);
      await done;
      await hungUp;
    } finally { vi.useRealTimers(); }
  });

  it("hangs up on an answer that does not end", async () => {
    answer = () => ({ status: 200, endless: true });
    await expect(uploadToBlossom(me, server, file, "cat.png", "image/png")).rejects.toThrow(/may not be a Blossom server/);
    await hungUp;
    expect(poured).toBeLessThan(50 * 1024 * 1024);
  });

  it("sends nothing when the upload is not signed", async () => {
    ndk.current = { signer: undefined };
    await expect(uploadToBlossom(me, server, file, "cat.png", "image/png")).rejects.toBeInstanceOf(NotSignedError);
    expect(requests).toEqual([]);
  });

  it("asks once more when the signature is there, and sends nothing when the answer is no", async () => {
    const { signer } = ndk.current as NDK;
    const signed = vi.spyOn(signer!, "sign");
    const asked = vi.fn(() => { expect(signed).toHaveBeenCalledTimes(1); throw new Error("it was removed from your list"); });
    await expect(uploadToBlossom(me, server, file, "cat.png", "image/png", asked)).rejects.toThrow("it was removed from your list");
    expect(asked).toHaveBeenCalledTimes(1);
    expect(requests).toEqual([]);
  });

  // A signature by the next account would tell this one's server whose file it is, and tie the two together.
  it("sends nothing when the key in hand is another account's", async () => {
    ndk.current = new NDK({ explicitRelayUrls: [], signer: NDKPrivateKeySigner.generate() });
    await expect(uploadToBlossom(me, server, file, "cat.png", "image/png")).rejects.toBeInstanceOf(NotSignedError);
    expect(requests).toEqual([]);
  });
  // A remote signer can answer with no signature. A token without one is no token: the upload stops, as for a refusal.
  it("sends nothing when the signer answers with no signature", async () => {
    ndk.current = new NDK({ explicitRelayUrls: [], signer: unsigned() });
    await expect(uploadToBlossom(me, server, file, "cat.png", "image/png")).rejects.toBeInstanceOf(NotSignedError);
    expect(requests).toEqual([]);
  });
});

describe("nip98PostAuth", () => {
  it("is for one address and one body, under the account's own key or not at all", async () => {
    const { nip98PostAuth } = await import("./nostr/uploadAuth");
    const header = await nip98PostAuth(me, "https://nostr.build/api", file);
    const event = JSON.parse(atob(header.replace(/^Nostr /, ""))) as NostrEvent;
    expect(verifyEvent(event)).toBe(true);
    expect([event.kind, event.pubkey, event.tags]).toEqual([27235, me, [["u", "https://nostr.build/api"], ["method", "POST"], ["payload", hash]]]);
    await expect(nip98PostAuth("f".repeat(64), "https://nostr.build/api", file)).rejects.toThrow(/this account's key/);
  });

  it("gives no header when the signer answers with no signature", async () => {
    const { nip98PostAuth } = await import("./nostr/uploadAuth");
    ndk.current = new NDK({ explicitRelayUrls: [], signer: unsigned() });
    await expect(nip98PostAuth(me, "https://nostr.build/api", file)).rejects.toThrow("did not sign");
  });
});

describe("blobAddress", () => {
  const home: MediaServer = { url: "https://media.example.com", host: "media.example.com", skipped: null };
  const plain = `https://media.example.com/${hash}.jpg`;
  const address = (answered: unknown, ext = "jpg") => blobAddress(answered, home, hash, ext);

  it("keeps the server's own address, on another host too, when it names the file and has an ending", () => {
    expect(address(`https://cdn.example.net/u/${hash}.webp`)).toBe(`https://cdn.example.net/u/${hash}.webp`);
  });

  it("uses the address every Blossom server answers at when the server's own would not do in a note", () => {
    const unusable: unknown[] = [
      undefined, 7, "", "nonsense", `/${hash}.jpg`,
      `http://media.example.com/${hash}.jpg`, // a server that does not know it is behind https
      `https://media.example.com/${hash}`, // no ending: the note would show a link, not the picture
      `https://media.example.com/${hash}.bin`,
      `https://media.example.com/${"0".repeat(64)}.jpg`,
      `https://me:secret@media.example.com/${hash}.jpg`,
      `https://media.example.com/${hash}.jpg?token=1`,
      `https://media.example.com/${hash}.jpg more words`,
      `https://media.example.com/)![x](https://evil.example/${hash}.jpg`,
      `javascript:alert("${hash}.jpg")`,
    ];
    for (const answered of unusable) expect(address(answered), String(answered)).toBe(plain);
    expect(address(undefined, "")).toBe(`https://media.example.com/${hash}`);
  });
});

describe("extensionFor", () => {
  it("goes by the type, then by the name", () => {
    expect(extensionFor("photo.JPEG", "image/jpeg")).toBe("jpg");
    expect(extensionFor("clip", "video/quicktime")).toBe("mov");
    expect(extensionFor("Book.PDF", "application/pdf")).toBe("pdf");
    expect(extensionFor("noending", "application/octet-stream")).toBe("");
  });
});
