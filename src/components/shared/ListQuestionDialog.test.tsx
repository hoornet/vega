import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, within, act } from "@testing-library/react";

vi.mock("../../hooks/useProfile", () => ({ useProfile: (pubkey: string) => (pubkey === "p1" ? { name: "Alice" } : { name: `Name ${pubkey}` }) }));

import { ListQuestionDialog } from "./ListQuestionDialog";
import { useListQuestionStore, type ListQuestion } from "../../stores/listQuestion";
import { setCurrentAccount } from "../../lib/currentAccount";

const use = vi.fn();
const startEmpty = vi.fn();
const ask = (over: Partial<ListQuestion> = {}) => act(() => useListQuestionStore.getState().open({
  list: "mutes", account: "me", holds: "2 people", people: ["p1", "p2"], mayStartEmpty: true,
  notNow: "your change is kept.", stands: () => true, use, startEmpty, ...over,
}));
const button = (name: string) => screen.queryByRole("button", { name });
const press = (name: string) => fireEvent.click(button(name)!);

beforeEach(() => {
  use.mockReset();
  startEmpty.mockReset();
  setCurrentAccount("me");
  useListQuestionStore.setState({ question: null });
  render(<ListQuestionDialog />);
});
afterEach(cleanup);

describe("ListQuestionDialog", () => {
  it("is not there until a question is opened, and says whose list it is about and who is in it", () => {
    expect(screen.queryByRole("dialog")).toBeNull();
    ask();
    expect(screen.getByRole("dialog", { name: "Is this your mute list?" })).toBeTruthy();
    expect(screen.getByText(/None of your relays has a mute list for you\. Vega kept a copy .* It has 2 people\./)).toBeTruthy();
    expect(within(screen.getByRole("list")).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["Alice", "Name p2"]);
    expect(screen.getByText(/Not now: your change is kept\./)).toBeTruthy();
  });

  it("gives the answer pressed, and closes", () => {
    ask();
    press("Use this list");
    expect([use.mock.calls.length, startEmpty.mock.calls.length]).toEqual([1, 0]);
    expect(screen.queryByRole("dialog")).toBeNull();
    ask();
    press("Start empty");
    expect([use.mock.calls.length, startEmpty.mock.calls.length]).toEqual([1, 1]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each(["Not now", "Close"])("%s answers nothing", (name) => {
    ask();
    press(name);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(use.mock.calls.length + startEmpty.mock.calls.length).toBe(0);
  });

  it("takes no answer about a copy that is gone by then", () => {
    let there = true;
    ask({ stands: () => there });
    there = false;
    press("Use this list");
    expect(use).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("does not take a stray Enter for an answer", () => {
    ask();
    expect(document.activeElement?.tagName).not.toBe("BUTTON");
  });

  it("does not offer to start empty while a relay is silent, and says why", () => {
    ask({ mayStartEmpty: false });
    expect(button("Start empty")).toBeNull();
    expect(screen.getByText(/at least one did not answer\./)).toBeTruthy();
    expect(screen.getByText(/once all your relays answer\. If one is gone for good, /)).toBeTruthy();
  });

  it.each([
    [["wss://a.example/"], "a.example did not answer."],
    [["wss://a.example", "ws://127.0.0.1:7777/"], "a.example and 127.0.0.1:7777 did not answer."],
    [["wss://a", "wss://b", "wss://c"], "a, b and c did not answer."],
    [["wss://a", "wss://b", "wss://c", "wss://d"], "4 of your relays did not answer."],
  ])("names the relays that were down: %s", (silent, said) => {
    ask({ mayStartEmpty: false, silent });
    expect(screen.getByRole("dialog").textContent).toContain(`do not have a mute list for you, and ${said}`);
  });

  it("asks about entries kept beside a list the relays have", () => {
    ask({ additions: true, holds: "1 person", people: ["p1"] });
    const dialog = screen.getByRole("dialog", { name: "Did you mute these people?" });
    expect(dialog.textContent).toContain("Not on your mute list, but kept on this computer by an earlier version: 1 person. Vega can't check that you added them.");
    expect(dialog.textContent).not.toMatch(/None of your relays|Start empty|Use this list/);
    press("Leave them out");
    expect([use.mock.calls.length, startEmpty.mock.calls.length]).toEqual([0, 1]);
    ask({ additions: true, list: "bookmarks", people: undefined, holds: "3 notes" });
    expect(screen.getByRole("dialog", { name: "Did you save these bookmarks?" })).toBeTruthy();
    press("Add them");
    expect([use.mock.calls.length, startEmpty.mock.calls.length]).toEqual([1, 1]);
    ask({ additions: true, list: "podcasts", people: undefined, lines: [{ text: "Morning Talk", address: "feeds.example.com/one.xml" }], holds: "1 podcast" });
    expect(screen.getByRole("dialog", { name: "Did you add these podcasts?" }).textContent).toContain("Not on your podcast list, but kept on this computer by an earlier version: 1 podcast.");
  });

  it("shows the first and the last of a long list, and all when asked", () => {
    ask({ people: Array.from({ length: 60 }, (_, i) => `k${i}`), holds: "60 people" });
    expect(screen.getAllByRole("listitem")).toHaveLength(60);
    expect(button("Show all 60")).toBeNull();
    act(() => useListQuestionStore.getState().close());
    ask({ people: Array.from({ length: 150 }, (_, i) => `k${i}`), holds: "150 people" });
    const items = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(items).toHaveLength(61);
    expect(items.slice(49, 52)).toEqual(["Name k49", "… 90 more …", "Name k140"]);
    expect(items[60]).toBe("Name k149");
    press("Show all 150");
    expect(screen.getAllByRole("listitem")).toHaveLength(150);
    expect(button("Show all 150")).toBeNull();
  });

  it("shows lines of text as they are, and no box for a list with nothing to name", () => {
    ask({ list: "mediaServers", people: undefined, lines: [{ text: "a.example" }], holds: "1 server" });
    expect(screen.getByRole("listitem").textContent).toBe("a.example");
    expect(screen.getByText(/Files you attach then go to nostr\.build until you add a server\./)).toBeTruthy();
    ask({ list: "podcasts", people: undefined, lines: [{ text: "Morning Talk", address: "feeds.example.com/one.xml" }], holds: "1 podcast" });
    expect(screen.getByText("Morning Talk")).toBeTruthy();
    expect(screen.getByText("feeds.example.com/one.xml")).toBeTruthy();
    ask({ list: "bookmarks", people: undefined, lines: undefined, holds: "3 notes" });
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.getByText(/It has 3 notes\. You can look at them under Bookmarks\./)).toBeTruthy();
  });
});
