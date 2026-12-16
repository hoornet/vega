import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../lib/nostr", () => ({ fetchReplaceableList: vi.fn(), publishReplaceableList: vi.fn() }));

import { builtInMayTake, serversForUpload, stillListed, useMediaServersStore } from "./mediaServers";
import type { MediaServer } from "../lib/mediaServers";
import { useToastStore } from "./toast";
import { fetchReplaceableList, publishReplaceableList } from "../lib/nostr";
import { setCurrentAccount } from "../lib/currentAccount";

const now = () => Math.floor(Date.now() / 1000);

const A = "https://a.example";
const B = "https://b.example";
const C = "https://c.example";

const state = () => useMediaServersStore.getState();
const urls = () => state().servers.map((s) => s.url);
const said = () => useToastStore.getState().toasts.map((t) => [t.type, t.message]);
const servers = (...list: string[]) => list.map((url) => ["server", url]);
const relaysHold = (tags: string[][], createdAt = 100, content = "") => vi.mocked(fetchReplaceableList).mockResolvedValue({ status: "found", list: { tags, content, createdAt } });
const relaysHoldNone = () => vi.mocked(fetchReplaceableList).mockResolvedValue({ status: "none" });
const nobodyAnswers = () => vi.mocked(fetchReplaceableList).mockResolvedValue({ status: "unknown" });
const oneStaysSilent = () => vi.mocked(fetchReplaceableList).mockResolvedValue({ status: "unknown", partly: true });
/** The lists that went out: kind, account, tags, content. */
const publishes = () => vi.mocked(publishReplaceableList).mock.calls.map(([kind, pubkey, base, tags]) => [kind, pubkey, tags, base.content] as const);
const recorded = (pubkey: string) => JSON.parse(localStorage.getItem(`wrystr_media_server_changes_${pubkey}`) ?? "null");
const NOTHING = { add: [], remove: [], front: [] };
const afterAMoment = () => vi.advanceTimersByTimeAsync(1100);
const signIn = async (pubkey: string) => { setCurrentAccount(pubkey); state().accountChanged(pubkey); await vi.advanceTimersByTimeAsync(0); };

beforeEach(async () => {
  vi.useFakeTimers();
  relaysHoldNone();
  vi.mocked(publishReplaceableList).mockReset().mockImplementation(async () => now());
  await vi.advanceTimersByTimeAsync(2000);
  for (const pk of ["me", "other"]) state().forgetAccount(pk);
  localStorage.clear();
  setCurrentAccount(null);
  state().accountChanged(null);
  useToastStore.setState({ toasts: [] });
  vi.mocked(publishReplaceableList).mockClear();
  vi.mocked(fetchReplaceableList).mockClear();
});
afterEach(() => { vi.useRealTimers(); });

describe("the list", () => {
  it("is the account's kind 10063, in its order", async () => {
    relaysHold(servers(B, A));
    await signIn("me");
    expect(fetchReplaceableList).toHaveBeenCalledWith(10063, "me");
    expect(urls()).toEqual([B, A]);
    expect(state().listOutcome).toBe("answered");
    expect(publishes()).toEqual([]);
  });

  it("publishes a change on top of what the relays hold, other tags and the content included", async () => {
    relaysHold([["alt", "mine"], ...servers(A, B)], 100, "kept");
    await signIn("me");
    state().changeServers({ add: C });
    state().changeServers({ first: C });
    expect(urls()).toEqual([C, A, B]);
    await afterAMoment();
    expect(publishes()).toEqual([[10063, "me", [["alt", "mine"], ...servers(C, A, B)], "kept"]]);
    expect(said()).toEqual([]);
  });

  it("applies the change to a list another app changed meanwhile, not over it", async () => {
    relaysHold(servers(A));
    await signIn("me");
    state().changeServers({ add: C });
    relaysHold(servers(A, B), 200);
    await afterAMoment();
    expect(publishes()).toEqual([[10063, "me", servers(A, B, C), ""]]);
    expect(urls()).toEqual([A, B, C]);
  });

  it("publishes an empty list when the last server is removed, so the other apps stop using it", async () => {
    relaysHold(servers(A));
    await signIn("me");
    state().changeServers({ remove: A });
    await afterAMoment();
    expect(publishes()).toEqual([[10063, "me", [], ""]]);
  });

  it("publishes nothing over a list it could not read, keeps the change, and sends it at the next start", async () => {
    oneStaysSilent();
    await signIn("me");
    expect(state().listOutcome).toBe("unreachable");
    state().changeServers({ add: C });
    await afterAMoment();
    expect(publishes()).toEqual([]);
    expect(urls()).toEqual([C]);
    expect(said()).toEqual([["error", expect.stringContaining("could not be read")]]);
    relaysHold(servers(A));
    await signIn("me");
    expect(publishes()).toEqual([[10063, "me", servers(A, C), ""]]);
  });

  it("keeps the change, and offers another try, when no relay took the list", async () => {
    await signIn("me");
    vi.mocked(publishReplaceableList).mockRejectedValueOnce(new Error("Not enough relays"));
    state().changeServers({ add: A });
    await afterAMoment();
    expect(said()).toEqual([["error", expect.stringContaining("the new list could not be published")]]);
    useToastStore.getState().toasts[0].action!.run();
    await vi.advanceTimersByTimeAsync(0);
    expect(publishes()[publishes().length - 1]).toEqual([10063, "me", servers(A), ""]);
    expect(said()).toEqual([["success", "Media servers published."]]);
  });

  it("is each account's own, and shows none of one account's to the next", async () => {
    relaysHold(servers(A));
    await signIn("me");
    state().setBuiltInToo(true);
    nobodyAnswers();
    await signIn("other");
    expect(urls()).toEqual([]);
    expect(state().builtInToo).toBe(false);
    state().accountChanged(null);
    setCurrentAccount(null);
    expect(state().listFor).toBeNull();
    await signIn("me");
    expect(urls()).toEqual([A]);
    expect(state().builtInToo).toBe(true);
  });

  it("is forgotten with the account", async () => {
    relaysHold(servers(A));
    await signIn("me");
    state().changeServers({ add: B });
    state().setBuiltInToo(true);
    state().forgetAccount("me");
    expect(Object.keys(localStorage)).toEqual([]);
  });

  it("keeps both moves when two servers are put first one after the other, before and after the first goes out", async () => {
    relaysHold(servers(A, B, C));
    await signIn("me");
    state().changeServers({ first: B });
    state().changeServers({ first: C });
    expect(urls()).toEqual([C, B, A]);
    await afterAMoment();
    expect(publishes()).toEqual([[10063, "me", servers(C, B, A), ""]]);
  });

  // Read while the last one is still going out, the relays' list would be the one from before it.
  it("reads the list for the next change only when the last one is out", async () => {
    await signIn("me");
    let out!: (at: number) => void;
    vi.mocked(publishReplaceableList).mockReturnValueOnce(new Promise((resolve) => { out = resolve; }));
    state().changeServers({ add: A });
    await afterAMoment();
    state().changeServers({ add: B });
    vi.mocked(fetchReplaceableList).mockClear();
    await afterAMoment();
    expect(fetchReplaceableList).not.toHaveBeenCalled();
    out(now());
    await vi.advanceTimersByTimeAsync(0);
    expect(publishes().map((c) => c[2])).toEqual([servers(A), servers(A, B)]);
    expect(recorded("me")).toEqual(NOTHING);
  });

  // A remote signer can take minutes, or never answer.
  it("gives up on a signer that does not answer, says so, and goes on to the next change", async () => {
    await signIn("me");
    vi.mocked(publishReplaceableList).mockReturnValueOnce(new Promise(() => {}));
    state().changeServers({ add: A });
    await vi.advanceTimersByTimeAsync(122_000);
    expect(said()).toEqual([["error", expect.stringContaining("could not be published")]]);
    state().changeServers({ add: B });
    await afterAMoment();
    expect(publishes()[1]).toEqual([10063, "me", servers(A, B), ""]);
  });

  // The relays keep the newest list. The one signed here was dated before the wait, so the other app's would win, and this change was gone.
  it("goes out once more when another app's list came while this one waited for its signature", async () => {
    relaysHold(servers(A));
    await signIn("me");
    const dated = now() + 1;
    let out!: (at: number) => void;
    vi.mocked(publishReplaceableList).mockReturnValueOnce(new Promise((resolve) => { out = resolve; }));
    state().changeServers({ add: C });
    await afterAMoment();
    relaysHold(servers(A, B), dated + 30); // and nothing here has read it yet
    await vi.advanceTimersByTimeAsync(40_000);
    out(dated);
    await afterAMoment();
    expect(publishes().map((c) => c[2])).toEqual([servers(A, C), servers(A, B, C)]);
    expect(urls()).toEqual([A, B, C]);
    expect(recorded("me")).toEqual(NOTHING);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(publishes()).toHaveLength(2);
  });

  // The change is on the relays then. Still recorded as waiting, it would be sent again at a later start, over what another app did since.
  it("counts as out when the signature comes after the time limit", async () => {
    await signIn("me");
    let out!: (at: number) => void;
    vi.mocked(publishReplaceableList).mockReturnValueOnce(new Promise((resolve) => { out = resolve; }));
    state().changeServers({ add: A });
    await afterAMoment();
    const dated = now();
    await vi.advanceTimersByTimeAsync(121_000);
    expect(said()).toEqual([["error", expect.stringContaining("could not be published")]]);
    relaysHold(servers(A), dated);
    out(dated);
    await vi.advanceTimersByTimeAsync(0);
    expect(said()).toEqual([]);
    expect(recorded("me")).toEqual(NOTHING);
    relaysHold([], dated + 400); // removed in another app
    await signIn("me");
    expect(urls()).toEqual([]);
    expect(publishes()).toHaveLength(1);
  });

  it("is not sent again when an earlier try is signed after a later one", async () => {
    await signIn("me");
    let out!: (at: number) => void;
    vi.mocked(publishReplaceableList).mockReturnValueOnce(new Promise((resolve) => { out = resolve; }));
    state().changeServers({ add: A });
    await afterAMoment();
    const dated = now();
    await vi.advanceTimersByTimeAsync(122_000);
    state().changeServers({ add: B });
    await afterAMoment();
    expect(publishes()).toHaveLength(2);
    relaysHold(servers(A, B), now());
    out(dated);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(publishes()).toHaveLength(2);
    expect(urls()).toEqual([A, B]);
  });

  it("counts as out when another account is signed in by then, and leaves nothing behind for one removed here", async () => {
    for (const removed of [false, true]) {
      relaysHoldNone();
      await signIn("me");
      let out!: (at: number) => void;
      vi.mocked(publishReplaceableList).mockReturnValueOnce(new Promise((resolve) => { out = resolve; }));
      state().changeServers({ add: A });
      await afterAMoment();
      await signIn("other");
      if (removed) state().forgetAccount("me");
      out(now());
      await vi.advanceTimersByTimeAsync(0);
      expect(recorded("me")).toEqual(removed ? null : NOTHING);
      expect(localStorage.getItem("wrystr_media_servers_me") === null).toBe(removed);
      expect(urls()).toEqual([]);
      state().forgetAccount("me");
    }
  });

  it("keeps the published list's own date", async () => {
    await signIn("me");
    vi.mocked(publishReplaceableList).mockResolvedValueOnce(777);
    state().changeServers({ add: A });
    await afterAMoment();
    expect(JSON.parse(localStorage.getItem("wrystr_media_servers_me")!).createdAt).toBe(777);
  });

  // One relay gave a list and another never answered: the silent one may hold a newer one.
  it("is asked for again after an answer that not every relay took part in", async () => {
    vi.mocked(fetchReplaceableList).mockResolvedValue({ status: "found", list: { tags: servers(A), content: "", createdAt: 100 }, partly: true });
    await signIn("me");
    expect(urls()).toEqual([A]);
    relaysHold(servers(B), 200);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(urls()).toEqual([B]);
    vi.mocked(fetchReplaceableList).mockClear();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fetchReplaceableList).not.toHaveBeenCalled();
  });

  it("goes out for one account while another's still waits for its signer", async () => {
    await signIn("me");
    vi.mocked(publishReplaceableList).mockReturnValueOnce(new Promise(() => {}));
    state().changeServers({ add: A });
    await afterAMoment();
    await signIn("other");
    state().changeServers({ add: B });
    await afterAMoment();
    expect(publishes().map((c) => c[1])).toEqual(["me", "other"]);
  });

  it("is asked for again when a relay stayed silent at the start, and then not any more", async () => {
    oneStaysSilent();
    await signIn("me");
    relaysHold(servers(A));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(urls()).toEqual([A]);
    expect(state().listOutcome).toBe("answered");
    vi.mocked(fetchReplaceableList).mockClear();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fetchReplaceableList).not.toHaveBeenCalled();
  });

  it("stops asking after a while, and does not ask for an account that is no longer signed in", async () => {
    nobodyAnswers();
    await signIn("me");
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fetchReplaceableList).toHaveBeenCalledTimes(3);
    await signIn("other");
    setCurrentAccount(null);
    state().accountChanged(null);
    vi.mocked(fetchReplaceableList).mockClear();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fetchReplaceableList).not.toHaveBeenCalled();
  });
});

describe("where a file may go", () => {
  const own = async () => (await serversForUpload("me")).map((s) => s.url);
  const at = (url: string): MediaServer => ({ url, host: new URL(url).host, skipped: null });

  it("is the account's own servers and nowhere else, unless the user allowed more", async () => {
    relaysHold(servers(B, A));
    await signIn("me");
    expect(await own()).toEqual([B, A]);
    expect(builtInMayTake("me", true)).toBe(false);
    state().setBuiltInToo(true);
    expect(builtInMayTake("me", true)).toBe(true);
  });

  it("is the built-in services for an account the relays say has no list, and for nobody signed in", async () => {
    await signIn("me");
    expect(await own()).toEqual([]);
    expect(builtInMayTake("me", false)).toBe(true);
    expect(await serversForUpload(null)).toEqual([]);
    expect(builtInMayTake(null, false)).toBe(true);
  });

  // An address Vega cannot use says the same as one it can: this person keeps their files somewhere of their own.
  it("is not the built-in services for an account whose one server Vega cannot use", async () => {
    for (const url of ["http://nas.example", "https://me:secret@a.example", "nonsense"]) {
      relaysHold(servers(url));
      await signIn("me");
      expect((await serversForUpload("me")).map((s) => s.skipped !== null), url).toEqual([true]);
      expect(builtInMayTake("me", false), url).toBe(false);
    }
  });

  it("follows the settings while an upload is under way", async () => {
    relaysHold(servers(A, B));
    await signIn("me");
    state().setBuiltInToo(true);
    expect(stillListed("me", at(B))).toBe(true);
    state().changeServers({ remove: B });
    state().setBuiltInToo(false);
    expect(stillListed("me", at(B))).toBe(false);
    expect(builtInMayTake("me", true)).toBe(false);
    // Taking the last server off the list is not permission to send this file somewhere else.
    state().changeServers({ remove: A });
    expect(builtInMayTake("me", true)).toBe(false);
    expect(builtInMayTake("me", false)).toBe(true);
  });

  // Attached right after the start, before the list came: it must not go to a service the user never chose.
  it("waits for the list", async () => {
    let come!: (v: { status: "found"; list: { tags: string[][]; content: string; createdAt: number } }) => void;
    vi.mocked(fetchReplaceableList).mockReturnValueOnce(new Promise((resolve) => { come = resolve; }));
    await signIn("me");
    const answer = vi.fn();
    void own().then(answer);
    await vi.advanceTimersByTimeAsync(3000);
    expect(answer).not.toHaveBeenCalled();
    come({ status: "found", list: { tags: servers(A), content: "", createdAt: 1 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(answer).toHaveBeenCalledWith([A]);
  });

  // The start publishes what the last session could not. With a remote signer that can wait for minutes, and the upload waited with it.
  it("does not wait for a publish that waits for a signer, this account's or the last one's", async () => {
    await signIn("me");
    vi.mocked(publishReplaceableList).mockRejectedValueOnce(new Error("no relay"));
    state().changeServers({ add: A });
    await afterAMoment();
    vi.mocked(publishReplaceableList).mockReturnValue(new Promise(() => {}));
    await signIn("me");
    expect(publishes()).toHaveLength(2);
    const answer = vi.fn();
    void own().then(answer);
    await vi.advanceTimersByTimeAsync(0);
    expect(answer).toHaveBeenCalledWith([A]);
    relaysHold(servers(B));
    await signIn("other");
    const others = vi.fn();
    void serversForUpload("other").then((list) => others(list.map((s) => s.url)));
    await vi.advanceTimersByTimeAsync(0);
    expect(others).toHaveBeenCalledWith([B]);
    // Back again while the first publish still waits: reading stands in no queue.
    await signIn("me");
    const back = vi.fn();
    void own().then(back);
    await vi.advanceTimersByTimeAsync(0);
    expect(back).toHaveBeenCalledWith([B, A]);
  });

  // Another app can change the list while Vega runs, and nothing tells Vega.
  it("is asked for again when the last answer is more than a minute old", async () => {
    await signIn("me");
    await vi.advanceTimersByTimeAsync(59_000);
    vi.mocked(fetchReplaceableList).mockClear();
    expect(await own()).toEqual([]);
    expect(fetchReplaceableList).not.toHaveBeenCalled();
    relaysHold(servers(A), now());
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await own()).toEqual([A]);
    expect(builtInMayTake("me", false)).toBe(false);
    // The next picture of the same note does not ask once more, and no answer later on is not "no servers".
    expect(await own()).toEqual([A]);
    expect(fetchReplaceableList).toHaveBeenCalledTimes(1);
    nobodyAnswers();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(await own()).toEqual([A]);
    expect(fetchReplaceableList).toHaveBeenCalledTimes(2);
  });

  it("is nothing when no relay answered, and asks them again the next time", async () => {
    nobodyAnswers();
    await signIn("me");
    await expect(serversForUpload("me")).rejects.toThrow(/none of your relays answered/);
    relaysHold(servers(A));
    expect(await own()).toEqual([A]);
  });

  // A relay that wants a sign-in to read never finishes its answer; people with one in their list could not post a picture.
  it("is the built-in services when one relay says there is no list and another never answers", async () => {
    oneStaysSilent();
    await signIn("me");
    expect(await own()).toEqual([]);
    expect(builtInMayTake("me", false)).toBe(true);
  });

  it("is the list of the last start when nobody answers now", async () => {
    relaysHold(servers(A));
    await signIn("me");
    nobodyAnswers();
    await signIn("me");
    expect(await own()).toEqual([A]);
  });

  it("is a server added here that waits to be published", async () => {
    nobodyAnswers();
    await signIn("me");
    state().changeServers({ add: A });
    expect(await own()).toEqual([A]);
    expect(builtInMayTake("me", false)).toBe(false);
  });

  // Storage is full: the list just read must decide, not the older one still in there.
  it("goes by the newest list also when it could not be saved", async () => {
    await signIn("me"); // saved: no servers
    relaysHold(servers(A));
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("QuotaExceededError"); });
    try {
      await signIn("me");
      expect(await own()).toEqual([A]);
      expect(builtInMayTake("me", false)).toBe(false);
      state().changeServers({ remove: A });
      state().changeServers({ add: B });
      expect(await own()).toEqual([B]);
    } finally { full.mockRestore(); }
  });

  // Written as "false" it would not fit, and the old "true" would be back at the next start.
  it("takes the permission for the built-in services back for good with storage full", async () => {
    relaysHold(servers(A));
    await signIn("me");
    state().setBuiltInToo(true);
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("QuotaExceededError"); });
    try { state().setBuiltInToo(false); } finally { full.mockRestore(); }
    expect(builtInMayTake("me", true)).toBe(false);
    expect(state().builtInToo).toBe(false);
    expect(localStorage.getItem("wrystr_media_built_in_me")).toBeNull();
  });

  it("takes back a permission that was only kept for the session", async () => {
    relaysHold(servers(A));
    await signIn("me");
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("QuotaExceededError"); });
    try { state().setBuiltInToo(true); } finally { full.mockRestore(); }
    expect(builtInMayTake("me", true)).toBe(true);
    state().setBuiltInToo(false);
    expect(builtInMayTake("me", true)).toBe(false);
  });
});
