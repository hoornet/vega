import { describe, it, expect } from "vitest";
import { tagValues, recordChange, withListChanges, hasChanges, noChanges, oldEntries, parseStoredChanges, listHeldByAnotherAccount, withOldAdded, withoutOld } from "./lists";

const base = [["p", "a"], ["p", "b"], ["t", "spam"], ["e", "note1"], ["word", "crypto"]];

describe("tagValues", () => {
  it("lists one tag kind in order, once each", () => {
    expect(tagValues([...base, ["p", "a"]], "p")).toEqual(["a", "b"]);
    expect(tagValues(base, "e")).toEqual(["note1"]);
    expect(tagValues(base, "a")).toEqual([]);
  });
});

describe("recordChange", () => {
  it("records an add and a remove, once each, and lets the later one win for one entry", () => {
    let c = recordChange(noChanges(), "p", { add: "x" });
    c = recordChange(c, "p", { add: "x" });
    c = recordChange(c, "p", { remove: "b" });
    expect(c).toEqual({ p: { add: ["x"], remove: ["b"] } });
    c = recordChange(c, "p", { remove: "x" });
    expect(c.p).toEqual({ add: [], remove: ["b", "x"] });
    c = recordChange(c, "p", { add: "b" });
    expect(c.p).toEqual({ add: ["b"], remove: ["x"] });
    expect(hasChanges(c)).toBe(true);
    expect(hasChanges(noChanges())).toBe(false);
    expect(hasChanges({ p: { add: [], remove: [] } })).toBe(false);
  });
});

describe("withListChanges", () => {
  it("applies this device's say to the relays' list and carries everything else over", () => {
    const next = withListChanges(base, { p: { add: ["c", "a"], remove: ["b"] }, e: { add: [], remove: ["note1"] } });
    expect(next).toEqual([["p", "a"], ["t", "spam"], ["word", "crypto"], ["p", "c"]]);
    // The base is untouched.
    expect(base).toHaveLength(5);
  });

  it("builds a first list from the changes alone", () => {
    expect(withListChanges([], { p: { add: ["a"], remove: ["z"] } })).toEqual([["p", "a"]]);
  });
});

describe("parseStoredChanges", () => {
  it("reads what was stored, strictly", () => {
    expect(parseStoredChanges(null)).toEqual({});
    expect(parseStoredChanges("{")).toEqual({});
    expect(parseStoredChanges("[1]")).toEqual({});
    expect(parseStoredChanges(JSON.stringify({ p: { add: ["a", 1], remove: null }, e: "x" }))).toEqual({ p: { add: ["a"], remove: [] } });
    expect(parseStoredChanges(JSON.stringify({ p: { old: ["a", 1] }, e: { old: [] } }))).toEqual({ p: { add: [], remove: [], old: ["a"] }, e: { add: [], remove: [] } });
  });
});

describe("entries an earlier version kept as added", () => {
  const changes = { p: { add: ["x", "c"], remove: ["b"], old: ["a", "c", "d"] }, e: { add: [], remove: [] } };

  it("count as no change, and are told apart from what is on the list", () => {
    expect(hasChanges({ p: { add: [], remove: [], old: ["a"] } })).toBe(false);
    expect(oldEntries(changes, base)).toEqual([["p", "c"], ["p", "d"]]);
    expect(oldEntries(changes, [["e", "d"]])).toHaveLength(3);
  });

  it("are added once their owner says so, first and once each, or let go of", () => {
    expect(withOldAdded(changes)).toEqual({ p: { add: ["a", "c", "d", "x"], remove: ["b"] }, e: { add: [], remove: [] } });
    expect(withoutOld(changes)).toEqual({ p: { add: ["x", "c"], remove: ["b"] }, e: { add: [], remove: [] } });
  });

  it("are no longer to be reviewed once added or removed by hand", () => {
    expect(recordChange(changes, "p", { add: "a" }).p).toEqual({ add: ["x", "c", "a"], remove: ["b"], old: ["c", "d"] });
    expect(recordChange(changes, "p", { remove: "d" }).p.old).toEqual(["a", "c"]);
    expect(recordChange({ p: { add: [], remove: [], old: ["a"] } }, "p", { remove: "a" })).toEqual({ p: { add: [], remove: ["a"] } });
  });
});

describe("listHeldByAnotherAccount", () => {
  const prefixes = ["wrystr_mute_list_", "wrystr_mute_changes_"];
  it("is true when another account keeps the list or its changes here", () => {
    expect(listHeldByAnotherAccount(["wrystr_mute_list_first"], prefixes, "me")).toBe(true);
    expect(listHeldByAnotherAccount(["x", "wrystr_mute_changes_first"], prefixes, "me")).toBe(true);
  });
  it("is false for this account's own keys, other lists and bare prefixes", () => {
    expect(listHeldByAnotherAccount(["wrystr_mute_list_me", "wrystr_mute_changes_me"], prefixes, "me")).toBe(false);
    expect(listHeldByAnotherAccount(["wrystr_bookmark_list_first", "wrystr_mutes", "wrystr_mute_list_"], prefixes, "me")).toBe(false);
    expect(listHeldByAnotherAccount([], prefixes, "me")).toBe(false);
  });
  it("does not count an account that cannot sign", () => {
    expect(listHeldByAnotherAccount(["wrystr_mute_list_viewer"], prefixes, "me", (pk) => pk === "viewer")).toBe(false);
  });
});
