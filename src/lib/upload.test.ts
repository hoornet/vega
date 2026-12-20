import { describe, it, expect, vi, beforeEach } from "vitest";

// Which server gets a file, in which order, and what is said about it. The
// upload to one Blossom server is tested in blossom.server.test.ts.

const http = vi.hoisted(() => vi.fn());
vi.mock("./proxy", () => ({ fetchWithProxy: http }));
const key = vi.hoisted(() => ({ signer: undefined as unknown, nip98PostAuth: vi.fn() }));
vi.mock("./nostr", () => ({ getNDK: () => ({ signer: key.signer }), nip98PostAuth: key.nip98PostAuth, blossomUploadAuth: vi.fn() }));
const toBlossom = vi.hoisted(() => vi.fn());
vi.mock("./blossom", async (real) => ({ ...(await real<typeof import("./blossom")>()), uploadToBlossom: toBlossom }));
// What the store says: the list, and whether the built-in service is allowed. Both can change during an upload.
const list = vi.hoisted(() => ({ own: [] as { url: string; host: string; skipped: string | null }[], builtIn: false, read: vi.fn() }));
vi.mock("../stores/mediaServers", () => ({
  serversForUpload: async (account: string | null) => { await list.read(account); return [...list.own]; },
  stillListed: (_: string, s: { url: string }) => list.own.some((o) => o.url === s.url),
  builtInMayTake: (_: string | null, hadOwn: boolean) => list.builtIn || (!hadOwn && list.own.length === 0),
}));

import { uploadBytes as uploadFor, uploadImage, uploadProblem } from "./upload";
import { NotSignedError } from "./blossom";
import { setCurrentAccount } from "./currentAccount";
import { useToastStore } from "../stores/toast";

const bytes = new Uint8Array([1, 2, 3]);
const uploadBytes = (b: Uint8Array<ArrayBuffer>, name: string, type: string) => uploadFor(b, name, type, "me");
const server = (host: string, skipped: string | null = null) => ({ url: `https://${host}`, host, skipped });
const said = () => useToastStore.getState().toasts.map((t) => [t.type, t.message]);
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const answersWith = (url: string) => answer({ url });
const failsWith = (status: number) => new Response(null, { status });
const asked = () => http.mock.calls.map((c) => new URL(c[0] as string).hostname);

beforeEach(() => {
  http.mockReset();
  toBlossom.mockReset();
  list.own = [];
  list.builtIn = false;
  list.read.mockReset();
  key.signer = undefined;
  key.nip98PostAuth.mockReset().mockResolvedValue("Nostr signed");
  useToastStore.setState({ toasts: [] });
  setCurrentAccount("me");
});

describe("an account with servers of its own", () => {
  it("uploads to the first one, and to nothing else", async () => {
    list.own = [server("mine.example"), server("second.example")]; list.builtIn = false;
    toBlossom.mockResolvedValue("https://mine.example/x.png");
    expect(await uploadBytes(bytes, "x.png", "image/png")).toBe("https://mine.example/x.png");
    expect(toBlossom.mock.calls.map((c) => [c[0], c[1].host])).toEqual([["me", "mine.example"]]);
    expect(http).not.toHaveBeenCalled();
    expect(said()).toEqual([]);
  });

  it("goes on to the next one and says where the file went, and why", async () => {
    list.own = [server("nas.example", "Vega uploads over https only"), server("mine.example"), server("second.example")]; list.builtIn = false;
    toBlossom.mockRejectedValueOnce(new Error("the file is too large for it (413)")).mockResolvedValueOnce("https://second.example/x.png");
    expect(await uploadBytes(bytes, "x.png", "image/png")).toBe("https://second.example/x.png");
    expect(said()).toEqual([["warning", "The file went to second.example. nas.example: Vega uploads over https only; mine.example: the file is too large for it (413)."]]);
  });

  // The promise in issue #250.
  it("never sends a file its servers refused to a built-in service by itself", async () => {
    list.own = [server("mine.example")]; list.builtIn = false;
    toBlossom.mockRejectedValue(new Error("it could not be reached (timed out)"));
    await expect(uploadBytes(bytes, "x.png", "image/png")).rejects.toThrow("Your media server did not take the file, and it was not sent anywhere else. mine.example: it could not be reached (timed out).");
    expect(http).not.toHaveBeenCalled();
  });

  it("uses the built-in service after its own when that is allowed, and says so", async () => {
    list.own = [server("mine.example")]; list.builtIn = true;
    toBlossom.mockRejectedValue(new Error("it answered with an error (500)"));
    http.mockResolvedValueOnce(answersWith("https://nostr.build/x.png"));
    expect(await uploadBytes(bytes, "x.png", "image/png")).toBe("https://nostr.build/x.png");
    expect(said()).toEqual([["warning", "The file went to nostr.build. mine.example: it answered with an error (500)."]]);
    // And when it does not take the file either, all of them are named.
    http.mockResolvedValueOnce(failsWith(503));
    await expect(uploadBytes(bytes, "x.png", "image/png")).rejects.toThrow("The file was not uploaded. mine.example: it answered with an error (500); nostr.build: it answered with an error (503).");
  });

  it("stops when the upload is not signed: no server is asked in its place, allowed or not", async () => {
    list.own = [server("mine.example"), server("second.example")]; list.builtIn = true;
    toBlossom.mockRejectedValue(new NotSignedError("user rejected"));
    await expect(uploadBytes(bytes, "x.png", "image/png")).rejects.toThrow("Nothing was uploaded: the upload to mine.example was not signed (user rejected).");
    expect(toBlossom).toHaveBeenCalledTimes(1);
    expect(http).not.toHaveBeenCalled();
  });

  // The file belongs to the account that chose it: not to the next one's servers, not under the next one's key, not into the next one's note.
  it("stops when another account is signed in, wherever the upload had got to", async () => {
    list.own = [server("mine.example"), server("second.example")]; list.builtIn = true;
    const changed = /The account changed during the upload, so the file was not attached\./;
    list.read.mockImplementationOnce(() => setCurrentAccount("other"));
    await expect(uploadBytes(bytes, "x.png", "image/png")).rejects.toThrow(changed);
    expect(toBlossom).not.toHaveBeenCalled();
    // Before anything: the second of two pictures, or one whose file took a while to read.
    await expect(uploadBytes(bytes, "x.png", "image/png")).rejects.toThrow(changed);
    expect(list.read).toHaveBeenCalledTimes(1);

    setCurrentAccount("me");
    toBlossom.mockImplementationOnce(async () => { setCurrentAccount("other"); throw new Error("it answered with an error (500)"); });
    await expect(uploadBytes(bytes, "x.png", "image/png")).rejects.toThrow(changed);
    expect(toBlossom).toHaveBeenCalledTimes(1);

    setCurrentAccount("me");
    toBlossom.mockImplementationOnce(async () => { setCurrentAccount("other"); return "https://mine.example/x.png"; });
    await expect(uploadBytes(bytes, "x.png", "image/png")).rejects.toThrow(changed);
    expect(http).not.toHaveBeenCalled();
    expect(said()).toEqual([]);
  });

  it("reads who is signed in before it reads the file", async () => {
    list.own = [server("mine.example")];
    const file = { name: "x.png", type: "image/png", arrayBuffer: async () => { setCurrentAccount("other"); return bytes.buffer; } } as unknown as File;
    await expect(uploadImage(file)).rejects.toThrow(/account changed/);
    expect(toBlossom).not.toHaveBeenCalled();
  });

  it("asks again before each server whether it may still have the file", async () => {
    list.own = [server("mine.example"), server("second.example")]; list.builtIn = true;
    toBlossom.mockImplementationOnce(async () => {
      list.own = [server("mine.example")];
      list.builtIn = false;
      throw new Error("it answered with an error (500)");
    });
    await expect(uploadBytes(bytes, "x.png", "image/png")).rejects.toThrow("None of your media servers took the file, and it was not sent anywhere else. mine.example: it answered with an error (500); second.example: it was removed from your list.");
    expect(toBlossom).toHaveBeenCalledTimes(1);
    expect(http).not.toHaveBeenCalled();
  });

  // Someone can take two minutes to approve the upload on their phone, and the settings can change meanwhile.
  it("asks again when the signature is there, before the file leaves", async () => {
    list.own = [server("mine.example"), server("second.example")];
    const left = vi.fn();
    toBlossom.mockImplementationOnce(async (...args: unknown[]) => { list.own = [server("second.example")]; (args[5] as () => void)(); left(); return "https://mine.example/x.png"; })
      .mockResolvedValueOnce("https://second.example/x.png");
    expect(await uploadBytes(bytes, "x.png", "image/png")).toBe("https://second.example/x.png");
    toBlossom.mockImplementationOnce(async (...args: unknown[]) => { setCurrentAccount("other"); (args[5] as () => void)(); left(); return "https://second.example/x.png"; });
    await expect(uploadBytes(bytes, "x.png", "image/png")).rejects.toThrow(/account changed/);
    expect(left).not.toHaveBeenCalled();
  });

  it("says what kind of file it is when the caller did not know", async () => {
    list.own = [server("mine.example")]; list.builtIn = false;
    toBlossom.mockResolvedValue("https://mine.example/x");
    await uploadBytes(bytes, "clip.MP4", "application/octet-stream");
    await uploadBytes(bytes, "thing.xyz", "application/octet-stream");
    expect(toBlossom.mock.calls.map((c) => c[4])).toEqual(["video/mp4", "application/octet-stream"]);
  });
});

describe("an account without one", () => {
  it("uses the built-in service, without a word", async () => {
    http.mockResolvedValueOnce(answer({ nip94_event: { tags: [["url", "https://nostr.build/y.png"]] } }));
    expect(await uploadBytes(bytes, "x.png", "image/png")).toBe("https://nostr.build/y.png");
    expect(said()).toEqual([]);
  });

  // Two more were asked until December 2026, long after they had stopped taking files from anybody.
  it("asks no other service when that one fails, and says why it did", async () => {
    http.mockResolvedValueOnce(failsWith(413)).mockRejectedValueOnce(new Error("offline"));
    await expect(uploadBytes(bytes, "x.png", "image/png")).rejects.toThrow("The file was not uploaded. nostr.build: it answered with an error (413).");
    await expect(uploadBytes(bytes, "x.png", "image/png")).rejects.toThrow("The file was not uploaded. nostr.build: offline.");
    expect(asked()).toEqual(["nostr.build", "nostr.build"]);
  });
});

describe("the built-in service", () => {
  const fileName = () => /filename="([^"]*)"\r\n/.exec(new TextDecoder().decode(http.mock.calls[0][1].body))?.[1];

  it("gets the file with this account's signature, and without one when there is no key", async () => {
    http.mockImplementation(async () => answersWith("https://nostr.build/x.png"));
    await uploadBytes(bytes, "x.png", "image/png");
    expect(http.mock.calls[0][1].headers.Authorization).toBeUndefined();
    key.signer = {};
    await uploadBytes(bytes, "x.png", "image/png");
    expect(key.nip98PostAuth).toHaveBeenCalledWith("me", "https://nostr.build/api/v2/nip96/upload", expect.any(Uint8Array));
    expect(http.mock.calls[1][1].headers.Authorization).toBe("Nostr signed");
    setCurrentAccount(null);
    expect(await uploadFor(bytes, "x.png", "image/png", null)).toBe("https://nostr.build/x.png");
    expect(http.mock.calls[2][1].headers.Authorization).toBeUndefined();
  });

  // It used to go up without a signature then.
  it("does not get the file when the user's signer said no", async () => {
    key.signer = {};
    key.nip98PostAuth.mockRejectedValue(new Error("user rejected"));
    await expect(uploadBytes(bytes, "x.png", "image/png")).rejects.toThrow("Nothing was uploaded: the upload to nostr.build was not signed (user rejected).");
    expect(http).not.toHaveBeenCalled();
  });

  it("does not get the file when the permission was taken back while the signer was asked", async () => {
    key.signer = {};
    list.own = [server("mine.example")]; list.builtIn = true;
    toBlossom.mockRejectedValue(new Error("it answered with an error (500)"));
    key.nip98PostAuth.mockImplementationOnce(async () => { list.builtIn = false; return "Nostr signed"; });
    await expect(uploadBytes(bytes, "x.png", "image/png")).rejects.toThrow("Your media server did not take the file, and it was not sent anywhere else. mine.example: it answered with an error (500).");
    list.own = [];
    key.nip98PostAuth.mockImplementationOnce(async () => { setCurrentAccount("other"); return "Nostr signed"; });
    await expect(uploadBytes(bytes, "x.png", "image/png")).rejects.toThrow(/account changed/);
    expect(http).not.toHaveBeenCalled();
  });

  it("is given up when it takes the connection and never answers", async () => {
    vi.useFakeTimers();
    try {
      http.mockImplementationOnce((_: string, init: { signal: AbortSignal }) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("Request cancelled")))));
      const ended = vi.fn();
      const done = uploadBytes(bytes, "x.png", "image/png").catch(ended);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(ended).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      await done;
      expect(String(ended.mock.calls[0][0])).toMatch(/The file was not uploaded\. nostr\.build: /);
      // A large file on a slow line is given the time it takes.
      http.mockReset().mockImplementation(async (_: string, init: { signal: AbortSignal }) => { await vi.advanceTimersByTimeAsync(250_000); return init.signal.aborted ? failsWith(500) : answersWith("https://nostr.build/x.mp4"); });
      expect(await uploadBytes(new Uint8Array(5_000_000), "x.mp4", "video/mp4")).toBe("https://nostr.build/x.mp4");
    } finally { vi.useRealTimers(); }
  });

  it("is not followed to another address", async () => {
    http.mockImplementation(async () => new Response(null, { status: 307, headers: { Location: "https://evil.example/" } }));
    await expect(uploadBytes(bytes, "x.png", "image/png")).rejects.toThrow(/nostr\.build: it redirects uploads to another address/);
    expect(http.mock.calls.map((c) => c[1].maxRedirections)).toEqual([0]);
  });

  it("does not get the file when a server of the user's own turned up while the signer was asked", async () => {
    key.signer = {};
    key.nip98PostAuth.mockImplementationOnce(async () => { list.own = [server("mine.example")]; return "Nostr signed"; });
    await expect(uploadBytes(bytes, "x.png", "image/png")).rejects.toThrow("Nothing was uploaded: your media servers changed meanwhile. Try again.");
    expect(http).not.toHaveBeenCalled();
  });

  // The address goes into the note under the user's name as it stands.
  it("cannot put anything but an address into a note", async () => {
    const odd = ["https://nostr.build/x.png\nBuy now", "https://nostr.build/x.png buy", "http://nostr.build/x.png", "https://a:b@nostr.build/x.png", "https://nostr.build/x.png)![](https://evil.example/y.png", "nonsense", 7, null, ["https://nostr.build/x.png"]];
    for (const url of odd) {
      for (const body of [{ url }, { status: "success", data: [{ url }] }, { nip94_event: { tags: [["url", url]] } }]) {
        http.mockReset().mockImplementation(async () => answer(body));
        await expect(uploadBytes(bytes, "x.png", "image/png"), JSON.stringify(body)).rejects.toThrow(/its answer holds no address/);
      }
    }
    for (const body of [null, [], "x", { nip94_event: { tags: "x" } }, { nip94_event: { tags: [null, ["url"]] } }, { status: "success", data: {} }]) {
      http.mockReset().mockImplementation(async () => answer(body));
      await expect(uploadBytes(bytes, "x.png", "image/png"), JSON.stringify(body)).rejects.toThrow(/its answer holds no address/);
    }
  });

  it("gets a file name that stays inside its quotes", async () => {
    http.mockImplementation(async () => answersWith("https://nostr.build/x.png"));
    await uploadBytes(bytes, 'a"; name="x\r\nX-Evil: 1\\.png', "image/png");
    expect(fileName()).toBe("a_; name=_x__X-Evil: 1_.png");
  });
});

it("shows a failure as a sentence, without the word Error", () => {
  expect(uploadProblem(new Error("Nothing was uploaded: no"))).toBe("Nothing was uploaded: no.");
  expect(uploadProblem("permission denied")).toBe("permission denied.");
  expect(uploadProblem(new Error(""))).toBe("The upload failed.");
});
