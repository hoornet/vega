import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, within, act } from "@testing-library/react";

vi.mock("../../lib/nostr", () => ({ getNDK: () => ({}), fetchReplaceableList: vi.fn(), publishReplaceableList: vi.fn(async () => Math.floor(Date.now() / 1000)) }));
const account = vi.hoisted(() => ({ pubkey: "me" as string | null, canSign: true }));
vi.mock("../../stores/user", () => ({ useUserStore: (pick: (s: unknown) => unknown) => pick(account), useCanSign: () => account.canSign }));

import { MediaServersSection } from "./MediaServersSection";
import { useMediaServersStore } from "../../stores/mediaServers";
import { useToastStore } from "../../stores/toast";
import { fetchReplaceableList } from "../../lib/nostr";
import { setCurrentAccount } from "../../lib/currentAccount";

const A = "https://a.example";
const B = "https://b.example";

const relaysHold = (...urls: string[]) => vi.mocked(fetchReplaceableList).mockResolvedValue({ status: "found", list: { tags: urls.map((u) => ["server", u]), content: "", createdAt: 1 } });
const open = async () => {
  setCurrentAccount(account.pubkey);
  await act(async () => { useMediaServersStore.getState().accountChanged(account.pubkey); });
  await act(async () => { render(<MediaServersSection />); });
};
const rows = () => screen.queryAllByRole("listitem").map((r) => r.textContent);
const field = () => screen.getByRole("textbox", { name: "Address of your Blossom server" });
const type = (text: string) => { fireEvent.change(field(), { target: { value: text } }); fireEvent.keyDown(field(), { key: "Enter" }); };

beforeEach(() => {
  account.pubkey = "me";
  account.canSign = true;
  useMediaServersStore.getState().forgetAccount("me");
  localStorage.clear();
  useToastStore.setState({ toasts: [] });
  vi.mocked(fetchReplaceableList).mockReset().mockResolvedValue({ status: "none" });
});
afterEach(cleanup);

describe("Media uploads in Settings", () => {
  it("says where files go for someone with no server, and offers no fallback for nothing", async () => {
    await open();
    expect(screen.getByText(/Files you attach go to nostr\.build/)).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(rows()).toEqual([]);
  });

  it("adds a server from what was typed, and empties the field", async () => {
    await open();
    type("Media.Example.com/");
    expect(rows()).toEqual(["media.example.comRemove"]);
    expect((field() as HTMLInputElement).value).toBe("");
    expect(screen.getByText(/Files you attach go to your server\./)).toBeTruthy();
    type("b.example");
    expect(screen.getByText(/go to the first server here/)).toBeTruthy();
  });

  it("says what is wrong with an address, and that one is there already", async () => {
    relaysHold(A);
    await open();
    type("http://b.example");
    expect(screen.getByRole("alert").textContent).toMatch(/https only/);
    expect(field().getAttribute("aria-invalid")).toBe("true");
    type("a.example");
    expect(screen.getByRole("alert").textContent).toMatch(/already on your list/);
    expect(rows()).toHaveLength(1);
  });

  it("puts another server first", async () => {
    relaysHold(A, B);
    await open();
    expect(screen.queryByRole("button", { name: "Make a.example first" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Make b.example first" }));
    expect(rows()[0]).toMatch(/^b\.exampleFirst choice/);
  });

  it("removes one, keeps the keyboard in the section, and Undo puts it back in its place", async () => {
    relaysHold(A, B);
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Remove a.example" }));
    expect(rows()).toEqual(["b.exampleRemove"]);
    expect(document.activeElement).toBe(field());
    act(() => useToastStore.getState().toasts[0].action!.run());
    expect(rows()[0]).toMatch(/^a\.example/);
  });

  // With the old order back, Undo would also take back the server made first since.
  it("puts one back behind the server made first since the removal", async () => {
    relaysHold(A, B, "https://c.example");
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Remove a.example" }));
    fireEvent.click(screen.getByRole("button", { name: "Make c.example first" }));
    act(() => useToastStore.getState().toasts[0].action!.run());
    expect(rows()).toHaveLength(3);
    expect(rows()[0]).toMatch(/^c\.exampleFirst choice/);
  });

  it("puts one back in its place behind a server Vega skips, too", async () => {
    relaysHold("http://nas.example", A, B);
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Remove a.example" }));
    act(() => useToastStore.getState().toasts[0].action!.run());
    expect(rows().map((r) => /^[a-z.]+?(?=Skipped|First|Make|Remove)/.exec(r ?? "")?.[0])).toEqual(["nas.example", "a.example", "b.example"]);
  });

  it("says that nothing is uploaded when Vega can use none of them, and where files go when that is allowed", async () => {
    relaysHold("http://nas.example", "nonsense");
    await open();
    expect(rows()).toEqual(["nas.exampleSkipped: Vega uploads over https onlyRemove", "nonsenseSkipped: Vega cannot use this addressRemove"]);
    expect(screen.getByText(/cannot upload to any server on your list, so files you attach are not uploaded\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("switch"));
    expect(screen.getByText(/so files you attach go to nostr\.build, or to another free service/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove nonsense" }));
    expect(rows()).toHaveLength(1);
    expect(screen.getByText(/cannot upload to the server on your list/)).toBeTruthy();
  });

  it("leaves the built-in services off until they are allowed", async () => {
    relaysHold(A);
    await open();
    const allowed = screen.getByRole("switch", { name: "Use the built-in services if my servers fail" });
    expect(allowed.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(allowed);
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText(/goes to nostr\.build, files\.sovbit\.host or nostrimg\.com/)).toBeTruthy();
  });

  it("shows an http:// server another app listed as skipped, and not as the one used first", async () => {
    relaysHold("http://nas.example:3000", A);
    await open();
    const [nas, a] = screen.getAllByRole("listitem");
    expect(nas.textContent).toMatch(/^nas\.example:3000Skipped/);
    expect(within(nas).queryByText("First choice")).toBeNull();
    expect(within(a).getByText("First choice")).toBeTruthy();
  });

  it("says when the list may be incomplete, and asks again on request", async () => {
    vi.mocked(fetchReplaceableList).mockResolvedValue({ status: "unknown" });
    await open();
    expect(screen.getByText(/servers you added in another app may be missing/)).toBeTruthy();
    relaysHold(A);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Ask again" })); });
    expect(rows()).toHaveLength(1);
    expect(screen.queryByText(/may be missing/)).toBeNull();
  });

  it("asks for the list each time it opens: another app may have changed it since", async () => {
    await open();
    cleanup();
    relaysHold(A);
    await act(async () => { render(<MediaServersSection />); });
    expect(rows()).toHaveLength(1);
  });

  it("only shows the list to an account that cannot sign", async () => {
    account.canSign = false;
    relaysHold(A, B);
    await open();
    expect(rows()).toHaveLength(2);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.getByText("Sign in with your key to change this list.")).toBeTruthy();
  });

  it("is not there when nobody is signed in", async () => {
    account.pubkey = null;
    await open();
    expect(screen.queryByText("Media uploads")).toBeNull();
  });
});
