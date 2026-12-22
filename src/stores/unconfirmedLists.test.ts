import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The review of saved lists (`isUnconfirmed`), across the stores. The follow
// list has its own in userFollows.test.ts.

const podcasts = vi.hoisted(() => ({ fetchPodcastList: vi.fn(), publishPodcastList: vi.fn() }));
vi.mock("../lib/nostr", () => ({ fetchReplaceableList: vi.fn(), publishReplaceableList: vi.fn() }));
vi.mock("../lib/nostr/podcasts", () => podcasts);
vi.mock("../lib/nostr/core", () => ({ getNDK: () => ({ signer: {} }) }));

import { fetchReplaceableList, publishReplaceableList } from "../lib/nostr";
import { setCurrentAccount } from "../lib/currentAccount";
import { useMuteStore } from "./mute";
import { useBookmarkStore } from "./bookmark";
import { serversForUpload, useMediaServersStore } from "./mediaServers";
import { usePodcastStore } from "./podcast";
import { useToastStore } from "./toast";
import { forgetAsked, useListQuestionStore, whatItHolds } from "./listQuestion";
import { oldEntries } from "../lib/lists";
import type { PodcastShow } from "../types/podcast";

const show = (name: string) => ({ feedUrl: `https://example.com/${name}.xml`, title: name }) as PodcastShow;
const A = "https://a.example";
const B = "https://b.example";

const NONE = { status: "none" } as const;
const ONE_DOWN = { status: "none" as const, down: ["wss://down.example"] };
const SOME_SILENT = { status: "unknown", partly: true } as const;
const NOBODY = { status: "unknown" } as const;

const question = () => useListQuestionStore.getState().question;
const answer = async (a: "use" | "empty") => { useListQuestionStore.getState().answer(a); await vi.advanceTimersByTimeAsync(5); };
const toasts = () => useToastStore.getState().toasts;
const press = () => toasts().find((t) => t.action?.label === "Check the list")?.action?.run();
const stored = (key: string) => JSON.parse(localStorage.getItem(key) ?? "null");
const inOrder = (tags: unknown) => [...(tags as string[][])].sort();
const settle = () => vi.advanceTimersByTimeAsync(1700);

/** The three lists that share one reader, and the change each is tried with. */
const LISTS = [
  {
    name: "mutes", key: "wrystr_mute_list_me", kind: 10000, copy: [["p", "x"], ["p", "y"]], added: ["p", "new"],
    start: () => useMuteStore.getState().fetchMuteList("me"), change: () => useMuteStore.getState().mute("new"),
    changeAgain: () => useMuteStore.getState().mute("second"), shown: () => useMuteStore.getState().mutedPubkeys, was: ["x", "y"], holds: "2 people",
  },
  {
    name: "bookmarks", key: "wrystr_bookmark_list_me", kind: 10003, copy: [["e", "x"], ["a", "30023:y:z"]], added: ["e", "new"],
    start: () => useBookmarkStore.getState().fetchBookmarks("me"), change: () => useBookmarkStore.getState().addBookmark("new"),
    changeAgain: () => useBookmarkStore.getState().addBookmark("second"), shown: () => [...useBookmarkStore.getState().bookmarkedIds, ...useBookmarkStore.getState().bookmarkedArticleAddrs], was: ["x", "30023:y:z"], holds: "1 note and 1 article",
  },
  {
    name: "media servers", key: "wrystr_media_servers_me", kind: 10063, copy: [["server", A]], added: ["server", B],
    start: async () => { useMediaServersStore.getState().accountChanged("me"); await vi.advanceTimersByTimeAsync(5); }, change: async () => useMediaServersStore.getState().changeServers({ add: B }),
    changeAgain: async () => useMediaServersStore.getState().changeServers({ add: "https://c.example" }), shown: () => useMediaServersStore.getState().servers.map((s) => s.url), was: [A], holds: "1 server",
  },
];

const relays = (answer: Awaited<ReturnType<typeof fetchReplaceableList>>) => vi.mocked(fetchReplaceableList).mockResolvedValue(answer);
const sent = () => vi.mocked(publishReplaceableList).mock.calls.map(([kind, who, base, tags]) => [kind, who, tags, base.content]);

beforeEach(async () => {
  vi.useFakeTimers();
  relays(NONE);
  vi.mocked(publishReplaceableList).mockReset().mockImplementation(async () => 1_800_000_000);
  podcasts.publishPodcastList.mockReset().mockResolvedValue(true);
  podcasts.fetchPodcastList.mockReset().mockResolvedValue(NONE);
  await vi.advanceTimersByTimeAsync(2000);
  usePodcastStore.getState().forgetAccount("me");
  forgetAsked();
  // What the relays said in the test before: a list that was read ends "they have none".
  setCurrentAccount("me");
  relays({ status: "found", list: { tags: [], content: "", createdAt: 1 } });
  await useMuteStore.getState().fetchMuteList("me");
  await useBookmarkStore.getState().fetchBookmarks("me");
  useMediaServersStore.getState().forgetAccount("me");
  relays(NONE);
  localStorage.clear();
  useListQuestionStore.setState({ question: null });
  useToastStore.setState({ toasts: [] });
  setCurrentAccount("me");
  vi.mocked(publishReplaceableList).mockClear();
});
afterEach(() => { vi.useRealTimers(); });

describe.each(LISTS)("a saved list of $name to review", (list) => {
  const keep = (content = "") => localStorage.setItem(list.key, JSON.stringify({ tags: list.copy, content, createdAt: 0 }));

  it.each([["none has it", NONE], ["one stays silent", SOME_SILENT], ["nobody answers", NOBODY]])("is shown at the start, and nothing is said or published: %s", async (_, read) => {
    keep();
    relays(read);
    await list.start();
    await settle();
    expect(list.shown()).toEqual(list.was);
    expect(sent()).toEqual([]);
    expect(toasts()).toEqual([]);
    expect(question()).toBeNull();
  });

  it.each([["none has it", NONE, true], ["one is down", ONE_DOWN, false], ["one stays silent", SOME_SILENT, false]])("offers the review after a change, which waits for it: %s", async (_, read, mayStartEmpty) => {
    keep();
    relays(read);
    await list.start();
    await list.change();
    await settle();
    expect(sent()).toEqual([]);
    expect(question(), "no dialog by itself").toBeNull();
    expect(toasts()).toHaveLength(1);
    press();
    expect(question()).toMatchObject({ account: "me", mayStartEmpty, holds: list.holds });
    expect(stored(list.key).createdAt).toBe(0);
  });

  it("offers no review while nobody answers: the list could not be read", async () => {
    keep();
    relays(NOBODY);
    await list.start();
    await list.change();
    await settle();
    expect(sent()).toEqual([]);
    expect(toasts().map((t) => [t.message.includes("could not be read"), t.action?.label])).toEqual([[true, "Try again"]]);
  });

  it("goes out with the change once its owner chose to use it", async () => {
    keep("private");
    await list.start();
    await list.change();
    await settle();
    press();
    await answer("use");
    expect(sent()).toEqual([[list.kind, "me", [...list.copy, list.added], "private"]]);
    expect(question()).toBeNull();
    expect(toasts().map((t) => t.type)).toEqual(["success"]);
  });

  it("is replaced by an empty one, and the change goes out", async () => {
    keep("private");
    await list.start();
    await list.change();
    await settle();
    press();
    await answer("empty");
    expect(sent()).toEqual([[list.kind, "me", [list.added], ""]]);
    expect(list.shown()).toEqual([list.added[1]]);
  });

  it("can only be used while a relay is silent", async () => {
    keep();
    relays(SOME_SILENT);
    await list.start();
    await list.change();
    await settle();
    press();
    await answer("empty");
    expect(sent()).toEqual([]);
    expect(stored(list.key).tags).toEqual(list.copy);
  });

  it("keeps the change when the review is put off", async () => {
    keep();
    await list.start();
    await list.change();
    await settle();
    press();
    useListQuestionStore.getState().close();
    useToastStore.setState({ toasts: [] });
    await list.start(); // read again in the same session
    await settle();
    expect(toasts()).toEqual([]);
    forgetAsked(); // the next start: the change is still not out
    await list.start();
    await settle();
    expect(sent()).toEqual([]);
    expect(toasts().map((t) => t.action?.label)).toEqual(["Check the list"]);
    useToastStore.setState({ toasts: [] });
    await list.start();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(toasts(), "once").toEqual([]);
    expect(question()).toBeNull();
    expect(list.shown()).toEqual(expect.arrayContaining([...list.was, list.added[1]]));
  });

  it("gives way to the list a relay returns, however old, and the open review closes", async () => {
    keep();
    await list.start();
    await list.change();
    await settle();
    press();
    const asked = question()!;
    relays({ status: "found", list: { tags: [], content: "", createdAt: 5 } });
    await list.start();
    await settle();
    expect(question()).toBeNull();
    expect(sent()).toEqual([[list.kind, "me", [list.added], ""]]);
    // The toast's button, pressed after that.
    useListQuestionStore.getState().open(asked);
    expect(question()).toBeNull();
    expect(list.shown()).toEqual([list.added[1]]);
  });

  it("in use, still gives way to a list a relay returns later", async () => {
    keep();
    vi.mocked(publishReplaceableList).mockResolvedValue(null); // no key: it stays here
    await list.start();
    await list.change();
    await settle();
    press();
    await answer("use");
    relays({ status: "found", list: { tags: [list.added], content: "", createdAt: 5 } });
    await list.start();
    await settle();
    expect(list.shown()).toEqual([list.added[1]]);
  });

  it("is not answered for another account", async () => {
    keep();
    await list.start();
    await list.change();
    await settle();
    press();
    setCurrentAccount("other");
    await answer("use");
    expect(sent()).toEqual([]);
    expect(stored(list.key).createdAt).toBe(0);
  });

  it("can be one with nothing in it that Vega shows", async () => {
    localStorage.setItem(list.key, JSON.stringify({ tags: [], content: "private", createdAt: 0 }));
    await list.start();
    await list.change();
    await settle();
    expect(sent()).toEqual([]);
    press();
    expect(question()).not.toBeNull();
  });

  it.each([["one stays silent", SOME_SILENT], ["nobody answers", NOBODY]])("is not built on when it is empty and the relays cannot tell: %s", async (_, read) => {
    localStorage.setItem(list.key, JSON.stringify({ tags: [], content: "", createdAt: 0 }));
    relays(read);
    await list.start();
    await list.change();
    await settle();
    expect(sent()).toEqual([]);
    expect(toasts().map((t) => [t.message.includes("could not be read"), t.action?.label])).toEqual([[true, "Try again"]]);
    expect(list.shown()).toEqual([list.added[1]]);
    relays(NONE);
    await list.start();
    await settle();
    expect(sent()).toEqual([[list.kind, "me", [list.added], ""]]);
  });

  it("started empty by its owner, is built on whatever the relays say", async () => {
    keep();
    vi.mocked(publishReplaceableList).mockResolvedValue(null); // no key: it stays here
    await list.start();
    await list.change();
    await settle();
    press();
    await answer("empty");
    vi.mocked(publishReplaceableList).mockClear().mockResolvedValue(1_800_000_000);
    relays(NOBODY);
    await list.start();
    await settle();
    expect(sent()).toEqual([[list.kind, "me", [list.added], ""]]);
  });

  it("is no matter for an empty list, or for one a relay has returned", async () => {
    for (const base of [{ tags: [], content: "", createdAt: 0 }, { tags: list.copy, content: "", createdAt: 100 }]) {
      localStorage.clear();
      vi.mocked(publishReplaceableList).mockClear();
      localStorage.setItem(list.key, JSON.stringify(base));
      await list.start();
      await list.change();
      await settle();
      expect(sent()).toEqual([[list.kind, "me", [...base.tags, list.added], ""]]);
    }
    expect(toasts()).toEqual([]);
  });
});

describe("where a file goes during the review of the media servers", () => {
  const KEY = "wrystr_media_servers_me";
  const keep = () => localStorage.setItem(KEY, JSON.stringify({ tags: [["server", A]], content: "", createdAt: 0 }));
  const start = LISTS[2].start;

  it.each([["none has it", NONE], ["one stays silent", SOME_SILENT]])("waits for the review: %s", async (_, read) => {
    keep();
    localStorage.setItem("wrystr_media_built_in_me", "true"); // allowed or not
    relays(read);
    await start();
    expect(useMediaServersStore.getState().unconfirmed).toBe("ask");
    await expect(serversForUpload("me")).rejects.toThrow("needs you to check your media servers first");
    press();
    expect(question()?.lines).toEqual([{ text: "a.example" }]);
    await answer("use");
    expect(useMediaServersStore.getState().unconfirmed).toBe("no");
    expect((await serversForUpload("me")).map((s) => s.url)).toEqual([A]);
    expect(sent(), "nothing was changed, so nothing goes out").toEqual([]);
  });

  it("waits for the relays while none answers, and says that", async () => {
    keep();
    relays(NOBODY);
    await start();
    expect(useMediaServersStore.getState()).toMatchObject({ unconfirmed: "unread", listOutcome: "unreachable" });
    await expect(serversForUpload("me")).rejects.toThrow("none of your relays answered");
    expect(toasts()).toEqual([]);
  });

  it("is the built-in service once its owner started empty", async () => {
    keep();
    await start();
    await expect(serversForUpload("me")).rejects.toThrow();
    press();
    await answer("empty");
    expect(await serversForUpload("me")).toEqual([]);
    relays(NOBODY);
    await start();
    expect(await serversForUpload("me")).toEqual([]);
  });

  it("asks the relays again about an empty list from an earlier session", async () => {
    const keepEmpty = () => localStorage.setItem(KEY, JSON.stringify({ tags: [], content: "", createdAt: 0 }));
    keepEmpty();
    relays(NOBODY);
    await start();
    expect(useMediaServersStore.getState().listOutcome).toBe("unreachable");
    await expect(serversForUpload("me")).rejects.toThrow("none of your relays answered");
    relays(SOME_SILENT);
    expect(await serversForUpload("me")).toEqual([]);
    relays(NONE);
    await start();
    expect(useMediaServersStore.getState().listOutcome).toBe("answered");
    // Answered once in this session, that stands while they are out of reach.
    relays(NOBODY);
    await start();
    expect(await serversForUpload("me")).toEqual([]);
    // Another account, or this one signed in anew, is asked about again.
    useMediaServersStore.getState().forgetAccount("me");
    keepEmpty();
    await start();
    await expect(serversForUpload("me")).rejects.toThrow("none of your relays answered");
  });

  it("is the server a relay's list names, asked for again at once", async () => {
    keep();
    await start();
    relays({ status: "found", list: { tags: [["server", B]], content: "", createdAt: 5 } });
    expect((await serversForUpload("me")).map((s) => s.url)).toEqual([B]);
    expect(toasts()).toEqual([]);
  });

  it("is said once, though a silent relay is asked again and again", async () => {
    keep();
    localStorage.setItem("wrystr_media_server_changes_me", JSON.stringify({ add: [B], remove: [], front: [] }));
    relays(SOME_SILENT);
    let said = 0;
    const stop = useToastStore.subscribe((now, before) => { if (now.toasts.length > before.toasts.length) said++; });
    await start();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    stop();
    expect(vi.mocked(fetchReplaceableList).mock.calls.length).toBeGreaterThan(3);
    expect(said).toBe(1);
  });

  it("a read-only account is asked nothing after a change", async () => {
    keep();
    localStorage.setItem("wrystr_accounts", JSON.stringify([{ pubkey: "me", loginType: "pubkey" }]));
    await start();
    await LISTS[2].change();
    await settle();
    expect([toasts(), sent()]).toEqual([[], []]);
  });

  it("the review opens from Settings too", async () => {
    keep();
    await start();
    await useMediaServersStore.getState().checkList();
    expect(question()).toMatchObject({ list: "mediaServers", mayStartEmpty: true });
  });
});

describe("reviewing the saved podcast list", () => {
  const MARK = "wrystr_podcast_unconfirmed:me";
  const RECORD = "wrystr_podcast_subs_unpublished:me";
  const urls = (...names: string[]) => names.map((name) => show(name).feedUrl);
  const keep = (mark: string | null = JSON.stringify(urls("x", "y"))) => {
    localStorage.setItem("wrystr_cache_version", "3");
    localStorage.setItem("wrystr_podcast_legacy_migrated", "1");
    localStorage.setItem("wrystr_podcast_subs:me", JSON.stringify([show("x"), show("y")]));
    if (mark !== null) localStorage.setItem(MARK, mark);
  };
  const start = async () => {
    usePodcastStore.setState({ activePubkey: null, subscriptions: [] });
    usePodcastStore.getState().setActiveAccount("me");
    await usePodcastStore.getState().hydrateSubscriptions("me");
    await settle();
  };
  const add = async (name: string) => { usePodcastStore.getState().subscribe(show(name)); await settle(); };
  const remove = async (name: string) => { usePodcastStore.getState().unsubscribe(show(name).feedUrl); await settle(); };
  const found = (...names: string[]) => podcasts.fetchPodcastList.mockResolvedValue({ status: "found", shows: names.map(show), createdAt: 5 });
  const titles = () => usePodcastStore.getState().subscriptions.map((s) => s.title);
  const published = () => podcasts.publishPodcastList.mock.calls.map(([shows]) => (shows as PodcastShow[]).map((s) => s.title));

  it("checks the review status at startup", async () => {
    keep();
    await start();
    expect(titles()).toEqual(["x", "y"]);
    expect(published()).toEqual([]);
    expect(toasts()).toEqual([]);
    localStorage.removeItem(MARK);
    await start();
    expect(published()).toEqual([["x", "y"]]);
  });

  it("reads a review status it cannot make out as the whole list", async () => {
    for (const odd of ["1", "{", "[1]", "null"]) {
      localStorage.clear();
      keep(odd);
      await start();
      expect(published(), odd).toEqual([]);
      await add("new");
      press();
      expect(question()?.lines, odd).toHaveLength(2);
    }
  });

  it.each([["use", ["x", "y", "new"]], ["empty", ["new"]]] as const)("asks after a change: %s", async (said, goesOut) => {
    keep();
    await start();
    await add("new");
    expect(published()).toEqual([]);
    press();
    expect(question()).toMatchObject({ holds: "2 podcasts", lines: [{ text: "x", address: "example.com/x.xml" }, { text: "y", address: "example.com/y.xml" }] });
    await answer(said);
    expect(published()).toEqual([goesOut]);
    expect(titles()).toEqual(goesOut);
    expect(localStorage.getItem(MARK)).toBeNull();
    // Settled for good: the next start has nothing to ask or to publish.
    found(...goesOut);
    await start();
    expect(published()).toEqual([goesOut]);
  });

  it("is mentioned at the start once a change made here waits for it", async () => {
    keep();
    await start();
    await remove("x");
    useToastStore.setState({ toasts: [] });
    forgetAsked();
    await start();
    expect(toasts().map((t) => t.action?.label)).toEqual(["Check the list"]);
    useToastStore.setState({ toasts: [] });
    await start();
    expect(toasts()).toEqual([]);
    expect(published()).toEqual([]);
  });

  it("asks a read-only account nothing", async () => {
    keep();
    localStorage.setItem("wrystr_accounts", JSON.stringify([{ pubkey: "me", loginType: "pubkey" }]));
    await start();
    await add("new");
    await start();
    expect([toasts(), published()]).toEqual([[], []]);
    expect(titles()).toEqual(["x", "y", "new"]);
  });

  it("does not lose a show just added when nothing about it fitted but the show", async () => {
    keep(null);
    localStorage.setItem("wrystr_cache_version", "2"); // the lists did not fit either
    const setItem = Storage.prototype.setItem;
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === MARK) throw new DOMException("full", "QuotaExceededError");
      return setItem.call(this, key, value);
    });
    try {
      podcasts.fetchPodcastList.mockResolvedValue(NOBODY);
      await start();
      await add("new");
      found("z");
      await start();
    } finally { full.mockRestore(); }
    expect(titles()).toEqual(["z", "new"]);
    expect(published()).toEqual([["z", "new"]]);
  });

  it("offers no empty list while a relay is down", async () => {
    keep();
    podcasts.fetchPodcastList.mockResolvedValue(ONE_DOWN);
    await start();
    await add("new");
    press();
    expect(question()?.mayStartEmpty).toBe(false);
  });

  it("is over once a relay returns the list", async () => {
    keep();
    found("z");
    await start();
    expect(titles()).toEqual(["z"]);
    expect(localStorage.getItem(MARK)).toBeNull();
  });

  it("takes in the relays' list although there is no room to note what is left to review", async () => {
    keep();
    localStorage.setItem("wrystr_cache_version", "2");
    found("z");
    const setItem = Storage.prototype.setItem;
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === MARK) throw new DOMException("full", "QuotaExceededError");
      return setItem.call(this, key, value);
    });
    try { await start(); } finally { full.mockRestore(); }
    expect(titles()).toEqual(["z"]);
  });

  it("goes on while there is no room for the relays' list", async () => {
    keep();
    found("z");
    const setItem = Storage.prototype.setItem;
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === "wrystr_podcast_subs:me") throw new DOMException("full", "QuotaExceededError");
      return setItem.call(this, key, value);
    });
    try { await start(); } finally { full.mockRestore(); }
    podcasts.fetchPodcastList.mockResolvedValue(NONE);
    await start();
    expect(titles()).toEqual(["x", "y"]);
    expect(published()).toEqual([]);
  });

  it("shows titles on one line, in one direction, each with the address of its feed", async () => {
    keep();
    localStorage.setItem("wrystr_podcast_subs:me", JSON.stringify([
      { feedUrl: "https://example.com/x.xml", title: " Morning\u202e\n\u2066Talk " },
      { feedUrl: "https://example.com/y.xml", title: "\u200f" },
    ]));
    await start();
    await add("new");
    press();
    expect(question()?.lines).toEqual([{ text: "Morning Talk", address: "example.com/x.xml" }, { text: "example.com/y.xml" }]);
  });

  it("asks nothing once every show in it was removed here", async () => {
    keep();
    await start();
    for (const name of ["x", "y"]) usePodcastStore.getState().unsubscribe(show(name).feedUrl);
    await settle();
    expect(published()).toEqual([[]]);
    expect(toasts()).toEqual([]);
  });

  it("is about the shows added or removed here no more", async () => {
    keep();
    await start();
    await remove("x");
    expect(stored(MARK), "kept for the next start").toEqual(urls("y"));
    await add("x");
    press();
    expect(question()?.lines).toHaveLength(1);
    await answer("empty");
    expect(published()).toEqual([["x"]]);
  });

  describe("with a record of changes from before", () => {
    const keepWithRecord = () => { keep(); localStorage.setItem(RECORD, JSON.stringify(urls("x", "y"))); };

    it("still waits for the review", async () => {
      keepWithRecord();
      await start();
      expect(published()).toEqual([]);
      expect(toasts(), "what an earlier version noted is no change made since").toEqual([]);
      await add("new");
      expect(published()).toEqual([]);
      press();
      expect(question()?.lines).toHaveLength(2);
    });

    // "x" is on the relays' list by now. "y" is not, and may be nowhere else.
    const withTheRelaysList = async () => { keepWithRecord(); found("z", "x"); await start(); };

    it("takes the relays' list, and keeps what it lacks for the review", async () => {
      await withTheRelaysList();
      expect(titles()).toEqual(["z", "x", "y"]);
      expect([published(), toasts()]).toEqual([[], []]);
      expect([stored(MARK), stored(RECORD)]).toEqual([urls("y"), urls("y")]);
      await start();
      expect(titles()).toEqual(["z", "x", "y"]);
      expect([published(), toasts()]).toEqual([[], []]);
    });

    it("needs no review of what the relays' list has by then", async () => {
      await withTheRelaysList();
      found("z", "x", "y");
      await start();
      expect(titles()).toEqual(["z", "x", "y"]);
      expect([localStorage.getItem(MARK), localStorage.getItem(RECORD)]).toEqual([null, null]);
      found("z", "x"); // taken off the list on another device
      await start();
      expect(titles()).toEqual(["z", "x"]);
      expect(published()).toEqual([]);
    });

    it.each([["use", ["z", "x", "new", "y"]], ["empty", ["z", "x", "new"]]] as const)("asks about what the relays' list lacks after a change: %s", async (said, goesOut) => {
      await withTheRelaysList();
      await add("new");
      expect(published()).toEqual([]);
      expect(titles()).toEqual(["z", "x", "new", "y"]);
      press();
      expect(question()).toMatchObject({ additions: true, mayStartEmpty: true, holds: "1 podcast", lines: [{ text: "y" }] });
      await answer(said);
      expect(published()).toHaveLength(1);
      expect([...published()[0]].sort()).toEqual([...goesOut].sort());
      expect([...titles()].sort()).toEqual([...goesOut].sort());
      expect([localStorage.getItem(MARK), localStorage.getItem(RECORD)]).toEqual([null, null]);
    });

    it("lets one removed here go without a question", async () => {
      await withTheRelaysList();
      await remove("y");
      expect(toasts()).toEqual([]);
      expect(published()).toEqual([["z", "x"]]);
      expect(titles()).toEqual(["z", "x"]);
    });

    it("keeps what the relays' list lacks for a read-only account, and asks nothing", async () => {
      localStorage.setItem("wrystr_accounts", JSON.stringify([{ pubkey: "me", loginType: "pubkey" }]));
      await withTheRelaysList();
      await add("new");
      await start();
      expect([...titles()].sort()).toEqual(["new", "x", "y", "z"]);
      expect([published(), toasts()]).toEqual([[], []]);
    });

    it("sends what was not published yet beside the list a relay returns meanwhile", async () => {
      keep();
      localStorage.setItem(RECORD, JSON.stringify(urls("y")));
      await start();
      await add("new");
      press();
      found("z");
      await answer("use");
      expect([...published()[0]].sort()).toEqual(["new", "y", "z"]);
    });

    it("keeps a removal made since", async () => {
      keepWithRecord();
      podcasts.fetchPodcastList.mockResolvedValue(NOBODY);
      await start();
      await remove("x");
      found("x", "y", "z");
      await start();
      expect(published()).toEqual([["y", "z"]]);
      expect(titles()).toEqual(["y", "z"]);
    });

    it("lets go of it with an empty list", async () => {
      keepWithRecord();
      await start();
      await add("new");
      podcasts.publishPodcastList.mockResolvedValue(false); // not out yet: the record stays
      press();
      await answer("empty");
      expect(stored(RECORD)).toEqual(urls("new"));
    });
  });

  it("covers the whole list while the stored lists are not all updated, and only until it is settled", async () => {
    keep(null);
    localStorage.setItem("wrystr_cache_version", "1");
    await start();
    expect(published()).toEqual([]);
    await add("new");
    press();
    expect(question()?.lines).toHaveLength(2);
    await answer("use");
    expect(published()).toEqual([["x", "y", "new"]]);
    await start();
    expect(published()).toHaveLength(2);
    expect(toasts().filter((t) => t.type === "error")).toEqual([]);
  });

  it("leaves nothing behind with a removed account", () => {
    keep();
    usePodcastStore.getState().forgetAccount("me");
    expect(localStorage.getItem(MARK)).toBeNull();
  });
});

// Entries an earlier version kept as added here: set apart by the cache step,
// or taken from the one list builds before v0.16.0 kept for the whole computer.
describe.each([
  { ...LISTS[0], changes: "wrystr_mute_changes_me", older: { wrystr_mutes: ["x", "y"] }, record: { p: { old: ["x", "y"] } }, tags: [["p", "x"], ["p", "y"]], drop: () => useMuteStore.getState().unmute("x"), dropped: ["p", "x"] },
  { ...LISTS[1], changes: "wrystr_bookmark_changes_me", older: { wrystr_bookmarks: ["x"], wrystr_bookmarks_articles: ["30023:y:z"] }, record: { e: { old: ["x"] }, a: { old: ["30023:y:z"] } }, tags: [["e", "x"], ["a", "30023:y:z"]], drop: () => useBookmarkStore.getState().removeBookmark("x"), dropped: ["e", "x"] },
])("$name an earlier version kept as added here", (list) => {
  const RELAYS = { tags: [[list.added[0], "theirs"]], content: "private", createdAt: 100 };
  const keep = () => localStorage.setItem(list.changes, JSON.stringify(list.record));
  const keepOlder = () => { for (const [key, value] of Object.entries(list.older)) localStorage.setItem(key, JSON.stringify(value)); };
  const olderLeft = () => Object.keys(list.older).filter((key) => localStorage.getItem(key) !== null);

  it.each([["for this account", keep], ["for the whole computer", keepOlder]])("are shown and wait for the review: kept %s, and no relay has a list", async (_, put) => {
    put();
    await list.start();
    await settle();
    expect(list.shown()).toEqual(list.was);
    expect([sent(), toasts(), olderLeft()]).toEqual([[], [], []]);
    await list.change();
    await settle();
    expect(sent()).toEqual([]);
    press();
    expect(question()).toMatchObject({ holds: list.holds, additions: false, mayStartEmpty: true });
    await answer("use");
    expect(sent()).toEqual([[list.kind, "me", expect.anything(), ""]]);
    expect(inOrder(sent()[0][2])).toEqual(inOrder([...list.tags, list.added]));
    expect(oldEntries(stored(list.changes), [])).toEqual([]);
  });

  it.each([["for this account", keep], ["for the whole computer", keepOlder]])("wait beside a list the relays have: kept %s", async (_, put) => {
    for (const [said, goesOut] of [["use", [...RELAYS.tags, ...list.tags, list.added]], ["empty", [...RELAYS.tags, list.added]]] as const) {
      localStorage.clear();
      vi.mocked(publishReplaceableList).mockClear();
      put();
      relays({ status: "found", list: RELAYS });
      await list.start();
      await settle();
      expect([...list.shown()].sort()).toEqual(["theirs", ...list.was].sort());
      expect([sent(), toasts()]).toEqual([[], []]);
      await list.change();
      await settle();
      expect(sent()).toEqual([]);
      press();
      expect(question()).toMatchObject({ holds: list.holds, additions: true, mayStartEmpty: true });
      await answer(said);
      const [[, , tags, content]] = sent() as [[number, string, string[][], string]];
      expect([...tags].sort()).toEqual([...goesOut].sort());
      expect(content).toBe("private");
      useToastStore.setState({ toasts: [] });
    }
  });

  it("need no review once the relays' list has them", async () => {
    keep();
    relays({ status: "found", list: { tags: list.tags, content: "", createdAt: 100 } });
    await list.start();
    await list.change();
    await settle();
    expect(sent()).toEqual([[list.kind, "me", [...list.tags, list.added], ""]]);
  });

  it("do not come back when the relays had them, and another device removed them since", async () => {
    keep();
    relays({ status: "found", list: { tags: list.tags, content: "", createdAt: 100 } });
    await list.start();
    relays({ status: "found", list: { ...RELAYS, createdAt: 200 } });
    await list.start();
    expect(list.shown()).toEqual(["theirs"]);
  });

  it("are not given the older list as well, by an account that took it before", async () => {
    keepOlder();
    localStorage.setItem(list.changes, JSON.stringify({ [list.added[0]]: { old: ["kept"] } }));
    await list.start();
    expect(list.shown()).toEqual(["kept"]);
    expect(olderLeft()).toEqual([]);
  });

  it("are asked about together with a saved list", async () => {
    keep();
    localStorage.setItem(list.key, JSON.stringify({ ...RELAYS, createdAt: 0 }));
    await list.start();
    await list.change();
    await settle();
    press();
    expect(question()).toMatchObject({ additions: false, mayStartEmpty: true });
    expect(question()?.holds).toMatch(/^(3 people|2 notes, 1 article) and other content/);
    await answer("empty");
    expect(sent()).toEqual([[list.kind, "me", [list.added], ""]]);
  });

  it("never replace a list a relay returned while the question was open", async () => {
    for (const said of ["use", "empty"] as const) {
      localStorage.clear();
      vi.mocked(publishReplaceableList).mockClear();
      keep();
      localStorage.setItem(list.key, JSON.stringify({ tags: [[list.added[0], "saved"]], content: "", createdAt: 0 }));
      relays(NONE);
      await list.start();
      await list.change();
      await settle();
      const open = toasts().find((t) => t.action?.label === "Check the list")!.action!;
      relays({ status: "found", list: RELAYS });
      await list.start();
      await settle();
      relays(NOBODY); // so what is kept here is what counts
      open.run();
      await answer(said);
      const [[, , base, tags]] = vi.mocked(publishReplaceableList).mock.calls;
      expect(base).toEqual(RELAYS);
      expect(tags).toContainEqual(RELAYS.tags[0]);
      expect(tags.some((t) => t[1] === "saved")).toBe(false);
      expect(tags.some((t) => t[1] === "x")).toBe(said === "use");
      useToastStore.setState({ toasts: [] });
    }
  });

  it("need no review where they were changed by hand", async () => {
    keep();
    localStorage.setItem(list.key, JSON.stringify(RELAYS));
    relays({ status: "found", list: RELAYS });
    await list.start();
    await list.drop();
    await settle();
    expect(list.shown()).not.toContain("x");
    press();
    expect(question()?.holds).toBe(list.name === "mutes" ? "1 person" : "1 article");
    await answer("use");
    expect(sent()).toHaveLength(1);
    expect((sent()[0][2] as string[][]).some((t) => t[1] === list.dropped[1])).toBe(false);
  });

  it("stay on record once confirmed with the saved list, until they are out", async () => {
    keep();
    localStorage.setItem(list.key, JSON.stringify({ tags: list.tags, content: "", createdAt: 0 }));
    vi.mocked(publishReplaceableList).mockResolvedValue(null); // the signer is not there: nothing goes out
    await list.start();
    await list.change();
    await settle();
    press();
    await answer("use");
    vi.mocked(publishReplaceableList).mockClear().mockResolvedValue(1_800_000_000);
    relays({ status: "found", list: RELAYS });
    await list.start();
    expect(inOrder(sent()[0][2])).toEqual(inOrder([...RELAYS.tags, ...list.tags, list.added]));
  });

  it("are mentioned at the start only when a change made here waits for them", async () => {
    keep();
    relays({ status: "found", list: RELAYS });
    await list.start();
    await settle();
    expect(toasts()).toEqual([]);
    await list.drop();
    await settle();
    useToastStore.setState({ toasts: [] });
    forgetAsked();
    await list.start();
    await settle();
    expect(toasts().map((t) => t.action?.label)).toEqual(["Check the list"]);
    expect(sent()).toEqual([]);
  });

  it("are added only as far as they were asked about", async () => {
    keep();
    const [first, second] = list.tags;
    relays({ status: "found", list: { ...RELAYS, tags: [...RELAYS.tags, first] } });
    await list.start();
    await list.change();
    await settle();
    press();
    expect(question()?.holds).toBe(list.name === "mutes" ? "1 person" : "1 article");
    // Another device takes the first one off before the answer.
    relays({ status: "found", list: { ...RELAYS, createdAt: 200 } });
    await answer("use");
    expect(inOrder(sent()[0][2])).toEqual(inOrder([...RELAYS.tags, second, list.added]));
    expect(oldEntries(stored(list.changes), [])).toEqual([]);
  });

  it("are shown to a read-only account, which is asked nothing", async () => {
    keep();
    localStorage.setItem("wrystr_accounts", JSON.stringify([{ pubkey: "me", loginType: "pubkey" }]));
    relays({ status: "found", list: RELAYS });
    vi.mocked(publishReplaceableList).mockResolvedValue(null);
    await list.start();
    await list.change();
    await settle();
    expect([...list.shown()].sort()).toEqual(["theirs", ...list.was, list.added[1]].sort());
    expect(toasts()).toEqual([]);
    expect(sent()).toEqual([]);
  });

  it("stay where they were when they cannot be saved", async () => {
    keepOlder();
    const setItem = Storage.prototype.setItem;
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === list.changes) throw new DOMException("full", "QuotaExceededError");
      return setItem.call(this, key, value);
    });
    try { await list.start(); await settle(); } finally { full.mockRestore(); }
    expect(olderLeft()).toEqual(Object.keys(list.older));
    await list.start();
    await settle();
    expect(list.shown()).toEqual(list.was);
    expect(olderLeft()).toEqual([]);
  });
});

describe.each(LISTS)("a first list of $name", (list) => {
  it("goes out although a relay is slow by then: they said that there is none", async () => {
    await list.start();
    relays(NOBODY);
    await list.change();
    await settle();
    expect(sent()).toEqual([[list.kind, "me", [list.added], ""]]);
    expect(toasts().filter((t) => t.type === "error")).toEqual([]);
  });

  it("is not started once a relay returned one, though there was no room to keep it here", async () => {
    await list.start();
    const setItem = Storage.prototype.setItem;
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === list.key) throw new DOMException("full", "QuotaExceededError");
      return setItem.call(this, key, value);
    });
    try {
      localStorage.removeItem(list.key);
      relays({ status: "found", list: { tags: [[list.added[0], "https://theirs.example"]], content: "", createdAt: 100 } });
      await list.start();
      relays(NOBODY);
      await list.change();
      await settle();
      for (const [, , tags] of sent()) expect(tags).toContainEqual([list.added[0], "https://theirs.example"]);
      expect(sent().length + toasts().filter((t) => t.message.includes("could not be read")).length).toBe(1);
    } finally { full.mockRestore(); }
  });

  it("is never replaced by the next change once it is out, though there was no room to keep it here", async () => {
    await list.start();
    const setItem = Storage.prototype.setItem;
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === list.key) throw new DOMException("full", "QuotaExceededError");
      return setItem.call(this, key, value);
    });
    try {
      localStorage.removeItem(list.key);
      await list.change();
      await settle();
      expect(sent()).toHaveLength(1);
      localStorage.removeItem(list.key);
      relays(NOBODY);
      await list.changeAgain();
      await settle();
      // Built on it, or not published while it cannot be read.
      for (const [, , tags] of sent()) expect(tags).toContainEqual(list.added);
      expect(sent().length + toasts().filter((t) => t.message.includes("could not be read")).length).toBe(2);
    } finally { full.mockRestore(); }
  });
});

describe("whatItHolds", () => {
  const list = (tags: string[][], content = "") => ({ tags, content });
  it("names what Vega shows, and that there is more", () => {
    expect(whatItHolds(list([["p", "x"]]), ["p"], [[1, "person", "people"]])).toBe("1 person");
    expect(whatItHolds(list([["p", "x"], ["t", "spam"], ["word", "gm"], ["alt", "Mutes"]]), ["p"], [[1, "person", "people"]])).toBe("1 person and 2 other entries");
    expect(whatItHolds(list([["e", "x"], ["t", "a"]], "…"), ["e", "a"], [[1, "note", "notes"], [0, "article", "articles"]])).toBe("1 note, 1 other entry and other content that Vega can't show");
  });

  it("says so when there is nothing to name", () => {
    expect(whatItHolds(list([["alt", "Mutes"]]), ["p"], [[0, "person", "people"]])).toBe("nothing that Vega can show");
    expect(whatItHolds(list([], "…"), ["p"], [[0, "person", "people"]])).toBe("other content that Vega can't show");
  });
});
