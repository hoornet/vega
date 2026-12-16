import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";

// Saved proxy settings that cannot be used. Until December 2026 a damaged
// settings file read as "off", and someone on Tor went out in the open. Now
// Vega connects to nothing until the proxy is saved again, and this section
// is where that is said and done.

const user = vi.hoisted(() => ({ pubkey: "11".repeat(32) as string | null, npub: "npub1harpo" as string | null, loggedIn: true, follows: [] as string[], followsStatus: "loaded", accounts: [{ pubkey: "11".repeat(32), npub: "npub1harpo", name: "Harpo", loginType: "nsec" }], removeAccount: vi.fn() }));
const backend = vi.hoisted(() => ({ saved: null as { enabled: boolean; url: string } | null, saves: [] as unknown[] }));
vi.mock("../../stores/user", () => ({ useUserStore: () => user, useCanSign: () => true, readSecretKey: vi.fn().mockResolvedValue(null) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn() }));
vi.mock("@tauri-apps/plugin-fs", () => ({ writeTextFile: vi.fn() }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args?: { settings: unknown }) => {
    if (cmd === "get_proxy_settings") {
      if (!backend.saved) throw "the proxy settings are damaged: EOF while parsing a value at line 1 column 0";
      return backend.saved;
    }
    if (cmd === "save_proxy_settings") { backend.saves.push(args?.settings); return null; }
    return null;
  }),
}));
vi.mock("../../lib/nostr", () => ({ getStoredRelayUrls: () => ["wss://a"] }));
vi.mock("../../lib/localRelay", () => ({ isLocalRelayEnabled: () => false, setLocalRelayEnabled: vi.fn(), connectLocalRelay: vi.fn(), disconnectLocalRelay: vi.fn(), getRelayPort: vi.fn(), getRelayStats: vi.fn() }));
vi.mock("../../lib/feedDiagnostics", () => ({ isDiagLogEnabled: () => false, setDiagLogEnabled: vi.fn(), getDiagLogPath: vi.fn() }));
vi.mock("../../lib/notifications", () => ({ getNotificationSettings: () => ({ mentions: true, dms: true, zaps: true, followers: true }), saveNotificationSettings: vi.fn(), ensurePermission: vi.fn() }));
vi.mock("../../lib/proxy", () => ({ refreshProxySettingsCache: vi.fn() }));
vi.mock("../../hooks/useProfile", () => ({ useProfile: () => null }));
vi.mock("./NWCWizard", () => ({ NWCWizard: () => <div>wallet wizard</div> }));
vi.mock("../sidebar/AccountSwitcher", () => ({ RemoveAccountConfirm: ({ name }: { name: string }) => <div role="alertdialog">Remove {name}?</div> }));

import { SettingsView } from "./SettingsView";
import { useUIStore } from "../../stores/ui";
import { useToastStore } from "../../stores/toast";
import { PROXY_UNUSABLE_TOAST } from "../../lib/proxyWarning";

const openProxy = () => {
  render(<SettingsView />);
  fireEvent.click(screen.getByRole("button", { name: "Go to Advanced" }));
};
const save = () => screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;

beforeEach(() => {
  localStorage.clear();
  backend.saved = null;
  backend.saves = [];
  useToastStore.setState({ toasts: [] });
  useUIStore.setState({ currentView: "settings", viewStack: [] });
});
afterEach(cleanup);

describe("the proxy section, when the saved settings cannot be used", () => {
  it("says Vega is connecting to nothing, and shows the proxy on with no address, so one press of Save cannot turn it off", async () => {
    openProxy();
    expect((await screen.findByRole("alert")).textContent).toMatch(/can't use your saved proxy settings, so it isn't connecting to anything/);
    expect(screen.getByRole("switch", { name: "Use proxy for connections" }).getAttribute("aria-checked")).toBe("true");
    expect((screen.getByPlaceholderText("socks5://127.0.0.1:9050") as HTMLInputElement).value).toBe("");
    expect(save().disabled).toBe(true);
    expect(screen.queryByText("Proxy URL is required")).toBeNull();
    fireEvent.change(screen.getByPlaceholderText("socks5://127.0.0.1:9050"), { target: { value: "socks5://127.0.0.1:9050" } });
    expect(save().disabled).toBe(false);
  });

  it("is put right by saving, here with the proxy switched off, which takes down the warning and the startup toast and asks for a restart", async () => {
    useToastStore.getState().addToast("Vega can't use your saved proxy settings", "error", { sticky: true, key: PROXY_UNUSABLE_TOAST });
    openProxy();
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("switch", { name: "Use proxy for connections" }));
    fireEvent.click(save());
    await waitFor(() => expect(backend.saves).toEqual([{ enabled: false, url: "" }]));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(useToastStore.getState().toasts).toEqual([]);
    expect(screen.getByText(/Restart Vega to apply it/)).toBeTruthy();
  });
});

describe("the proxy section, with settings that can be used", () => {
  it("says nothing of the kind, and offers Save only once something changed", async () => {
    backend.saved = { enabled: true, url: "socks5://127.0.0.1:9050" };
    openProxy();
    await waitFor(() => expect((screen.getByPlaceholderText("socks5://127.0.0.1:9050") as HTMLInputElement).value).toBe("socks5://127.0.0.1:9050"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(save().disabled).toBe(true);
  });
});
