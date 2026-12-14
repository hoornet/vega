import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../lib/nostr", () => ({ fetchReplaceableList: vi.fn(), publishReplaceableList: vi.fn() }));

import { useBookmarkStore } from "./bookmark";
import { useToastStore } from "./toast";
import { fetchReplaceableList, publishReplaceableList } from "../lib/nostr";
import { setCurrentAccount } from "../lib/currentAccount";

const now = () => Math.floor(Date.now() / 1000);

const toasts = () => useToastStore.getState().toasts;
const said = () => toasts().map((t) => [t.type, t.message]);
const state = () => useBookmarkStore.getState();
const published = async () => { await vi.advanceTimersByTimeAsync(1100); };
const list = (tags: string[][], content = "", createdAt = 100) => ({ status: "found" as const, list: { tags, content, createdAt } });
const relaysHold = (tags: string[][], content = "", createdAt = 100) => vi.mocked(fetchReplaceableList).mockResolvedValue(list(tags, content, createdAt));
const relaysHoldNone = () => vi.mocked(fetchReplaceableList).mockResolvedValue({ status: "none" });
const relaysCannotTell = () => vi.mocked(fetchReplaceableList).mockResolvedValue({ status: "unknown" });
/** The last list that went out: kind, account, tags, content. */
const lastPublished = () => { const [kind, pubkey, base, tags] = vi.mocked(publishReplaceableList).mock.calls.slice(-1)[0]; return [kind, pubkey, tags, base.content]; };

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  vi.mocked(publishReplaceableList).mockReset().mockImplementation(async () => now());
  relaysHoldNone();
  await vi.advanceTimersByTimeAsync(2000);
  vi.mocked(publishReplaceableList).mockClear();
  vi.mocked(fetchReplaceableList).mockClear();
  useBookmarkStore.setState({ bookmarkedIds: [], bookmarkedArticleAddrs: [], listOutcome: "pending", listFor: null });
  useToastStore.setState({ toasts: [] });
  setCurrentAccount("me");
});
afterEach(() => { vi.useRealTimers(); });

describe("fetchBookmarks: how the load ended", () => {
  // "No bookmarked notes." used to be the answer to a fetch nobody answered.
  it("is unreachable when the relays could not tell and nothing was read before", async () => {
    relaysCannotTell();
    await state().fetchBookmarks("me");
    expect(state().listOutcome).toBe("unreachable");
  });

  it("is answered when every relay answered and there is no list", async () => {
    await state().fetchBookmarks("me");
    expect(state().listOutcome).toBe("answered");
  });

  it("is answered when a list came back, notes or articles, with every tag kept", async () => {
    useBookmarkStore.setState({ listOutcome: "unreachable" });
    relaysHold([["a", "30023:pk:d"], ["e", "n1"], ["t", "reading"]], "private");
    await state().fetchBookmarks("me");
    expect(state().listOutcome).toBe("answered");
    expect(state().bookmarkedArticleAddrs).toEqual(["30023:pk:d"]);
    expect(state().bookmarkedIds).toEqual(["n1"]);
    expect(publishReplaceableList).not.toHaveBeenCalled();
  });

  it("keeps the list this device read before when nobody answers, and is answered from it", async () => {
    relaysHold([["e", "n1"]]);
    await state().fetchBookmarks("me");
    relaysCannotTell();
    await state().fetchBookmarks("me");
    expect(state().bookmarkedIds).toEqual(["n1"]);
    expect(state().listOutcome).toBe("answered");
  });

  it("is an error when the read failed", async () => {
    vi.mocked(fetchReplaceableList).mockRejectedValue(new Error("boom"));
    await state().fetchBookmarks("me");
    expect(state().listOutcome).toBe("error");
  });

  it("takes the bookmarks an older build kept on this computer as this account's, once", async () => {
    localStorage.setItem("wrystr_bookmarks", JSON.stringify(["old-note"]));
    localStorage.setItem("wrystr_bookmarks_articles", JSON.stringify(["30023:pk:old"]));
    relaysHold([["e", "n1"]]);
    await state().fetchBookmarks("me");
    expect(state().bookmarkedIds).toEqual(["n1", "old-note"]);
    expect(state().bookmarkedArticleAddrs).toEqual(["30023:pk:old"]);
    expect(lastPublished()).toEqual([10003, "me", [["e", "n1"], ["e", "old-note"], ["a", "30023:pk:old"]], ""]);
  });

  it("gives the old computer-wide bookmarks to the first account only, then lets go of them", async () => {
    localStorage.setItem("wrystr_bookmarks", JSON.stringify(["old-note"]));
    localStorage.setItem("wrystr_bookmarks_articles", JSON.stringify(["30023:pk:old"]));
    await state().fetchBookmarks("me");
    expect(state().bookmarkedIds).toEqual(["old-note"]);
    expect(localStorage.getItem("wrystr_bookmarks")).toBeNull();
    expect(localStorage.getItem("wrystr_bookmarks_articles")).toBeNull();
    setCurrentAccount("other");
    await state().fetchBookmarks("other");
    expect(state().bookmarkedIds).toEqual([]);
    expect(state().bookmarkedArticleAddrs).toEqual([]);
  });

  it("leaves the old bookmarks to an account that can sign", async () => {
    localStorage.setItem("wrystr_bookmarks", JSON.stringify(["old-note"]));
    localStorage.setItem("wrystr_accounts", JSON.stringify([{ pubkey: "viewer", loginType: "pubkey" }]));
    setCurrentAccount("viewer");
    await state().fetchBookmarks("viewer");
    expect(state().bookmarkedIds).toEqual([]);
    expect(localStorage.getItem("wrystr_bookmarks")).not.toBeNull();
  });

  it("gives the old bookmarks to an account that was read-only first and signs in with its key later", async () => {
    localStorage.setItem("wrystr_bookmarks", JSON.stringify(["old-note"]));
    localStorage.setItem("wrystr_accounts", JSON.stringify([{ pubkey: "me", loginType: "pubkey" }]));
    await state().fetchBookmarks("me");
    expect(state().bookmarkedIds).toEqual([]);
    localStorage.setItem("wrystr_accounts", JSON.stringify([{ pubkey: "me", loginType: "nsec" }]));
    await state().fetchBookmarks("me");
    expect(state().bookmarkedIds).toEqual(["old-note"]);
    expect(localStorage.getItem("wrystr_bookmarks")).toBeNull();
  });

  it("hands the old bookmarks over at the next load when they could not be saved", async () => {
    localStorage.setItem("wrystr_bookmarks", JSON.stringify(["old-note"]));
    const setItem = Storage.prototype.setItem;
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (key.startsWith("wrystr_bookmark_changes_")) throw new DOMException("full", "QuotaExceededError");
      return setItem.call(this, key, value);
    });
    try {
      await state().fetchBookmarks("me");
    } finally {
      full.mockRestore();
    }
    expect(localStorage.getItem("wrystr_bookmarks")).not.toBeNull();
    await state().fetchBookmarks("me");
    expect(state().bookmarkedIds).toEqual(["old-note"]);
    expect(localStorage.getItem("wrystr_bookmarks")).toBeNull();
  });

  it("does not give bookmarks an earlier build already handed over to the next account, and lets go of them", async () => {
    localStorage.setItem("wrystr_bookmarks", JSON.stringify(["old-note"]));
    localStorage.setItem("wrystr_bookmark_changes_first", "{}");
    await state().fetchBookmarks("me");
    expect(state().bookmarkedIds).toEqual([]);
    expect(localStorage.getItem("wrystr_bookmarks")).toBeNull();
  });
});

describe("fetchBookmarks: what is known while it is asking", () => {
  const during = async (pubkey: string) => {
    let seen: string | undefined;
    vi.mocked(fetchReplaceableList).mockImplementation(async () => { seen = state().listOutcome; return { status: "none" }; });
    await state().fetchBookmarks(pubkey);
    return seen;
  };

  it("starts as not asked", () => {
    expect(useBookmarkStore.getInitialState().listOutcome).toBe("pending");
  });

  it("is not known while the first fetch is under way", async () => {
    expect(await during("me")).toBe("pending");
    expect(state().listOutcome).toBe("answered");
  });

  it("keeps an answer already given for this account while it asks again", async () => {
    await during("me");
    expect(await during("me")).toBe("answered");
  });

  it("is not known again for another account", async () => {
    await during("me");
    setCurrentAccount("someone-else");
    expect(await during("someone-else")).toBe("pending");
  });

  for (const failed of ["unreachable", "error"] as const) {
    it(`is not known again when the last fetch was ${failed}`, async () => {
      useBookmarkStore.setState({ listOutcome: failed, listFor: "me" });
      expect(await during("me")).toBe("pending");
    });
  }
});

describe("bookmarking and the relays", () => {
  it("keeps the bookmark here at once, and publishes the relays' list with it a second later, content and other tags kept", async () => {
    relaysHold([["e", "n1"], ["t", "reading"]], "private");
    await state().fetchBookmarks("me");
    await state().addBookmark("n2");
    await state().addArticleBookmark("30023:pk:d");
    expect(state().bookmarkedIds).toEqual(["n1", "n2"]);
    expect(state().isBookmarked("n2")).toBe(true);
    expect(publishReplaceableList).not.toHaveBeenCalled();
    await published();
    expect(publishReplaceableList).toHaveBeenCalledTimes(1);
    expect(lastPublished()).toEqual([10003, "me", [["e", "n1"], ["t", "reading"], ["e", "n2"], ["a", "30023:pk:d"]], "private"]);
  });

  it("publishes nothing while the relays' list is not known, keeps the bookmark here, and says so", async () => {
    relaysCannotTell();
    await state().fetchBookmarks("me");
    await state().addBookmark("n2");
    await published();
    expect(publishReplaceableList).not.toHaveBeenCalled();
    expect(state().bookmarkedIds).toEqual(["n2"]);
    expect(said()).toEqual([["error", "Couldn't publish your bookmarks: the list on your relays could not be read. The change is kept on this device, and Vega will try again when it next starts."]]);
    useToastStore.setState({ toasts: [] });
    relaysHold([["e", "n1"]]);
    await state().fetchBookmarks("me");
    expect(lastPublished()).toEqual([10003, "me", [["e", "n1"], ["e", "n2"]], ""]);
  });

  it("a removal holds here until it goes out, and goes out on the list as the relays hold it", async () => {
    relaysHold([["e", "n1"], ["e", "n2"]]);
    await state().fetchBookmarks("me");
    vi.mocked(publishReplaceableList).mockRejectedValueOnce(new Error("no relay"));
    await state().removeBookmark("n1");
    await published();
    expect(said()).toEqual([["error", "Couldn't publish your bookmarks. The removal is on this device only until it goes out; Vega will try again when it next starts."]]);
    expect(state().bookmarkedIds).toEqual(["n2"]);
    useToastStore.setState({ toasts: [] });
    // Another device added n3 meanwhile; the removal still applies.
    relaysHold([["e", "n1"], ["e", "n2"], ["e", "n3"]], "", 200);
    await state().fetchBookmarks("me");
    expect(lastPublished()).toEqual([10003, "me", [["e", "n2"], ["e", "n3"]], ""]);
    expect(state().bookmarkedIds).toEqual(["n2", "n3"]);
    expect(said()).toEqual([]);
  });

  it("Try again publishes on the list as the relays hold it now, and says so", async () => {
    await state().fetchBookmarks("me");
    vi.mocked(publishReplaceableList).mockRejectedValue(new Error("no relay"));
    await state().addBookmark("n2");
    await published();
    expect(said()).toEqual([["error", "Couldn't publish your bookmarks. The new one is saved on this device only until it goes out; Vega will try again when it next starts."]]);
    vi.mocked(publishReplaceableList).mockImplementation(async () => now());
    toasts()[0].action!.run();
    await vi.advanceTimersByTimeAsync(10);
    expect(said()).toEqual([["success", "Bookmarks published."]]);
  });

  it("says why when a retry had nothing to sign with", async () => {
    await state().fetchBookmarks("me");
    vi.mocked(publishReplaceableList).mockRejectedValue(new Error("no relay"));
    await state().addBookmark("n2");
    await published();
    vi.mocked(publishReplaceableList).mockResolvedValue(null);
    toasts()[0].action!.run();
    await vi.advanceTimersByTimeAsync(10);
    expect(said()).toEqual([["error", "Couldn't publish your bookmarks: you are not signed in with a key that can sign."]]);
  });

  it("does not publish a change as the next account", async () => {
    await state().fetchBookmarks("me");
    await state().addBookmark("n2");
    setCurrentAccount("other");
    await published();
    expect(publishReplaceableList).not.toHaveBeenCalled();
    expect(localStorage.getItem("wrystr_bookmark_changes_me")).toContain("n2");
  });

  it("shows each account its own list", async () => {
    relaysHold([["e", "mine"]]);
    await state().fetchBookmarks("me");
    setCurrentAccount("other");
    relaysHold([["e", "theirs"]]);
    await state().fetchBookmarks("other");
    expect(state().bookmarkedIds).toEqual(["theirs"]);
    expect(state().listFor).toBe("other");
  });
});

describe("read state of articles", () => {
  it("is kept on this device", () => {
    state().markArticleRead("30023:pk:d");
    expect(state().isArticleRead("30023:pk:d")).toBe(true);
    state().markArticleUnread("30023:pk:d");
    expect(state().isArticleRead("30023:pk:d")).toBe(false);
  });
});
