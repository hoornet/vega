import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));

import { invoke } from "@tauri-apps/api/core";
import { sayIfProxyUnusable, PROXY_UNUSABLE_TOAST } from "./proxyWarning";
import { refreshProxySettingsCache } from "./proxy";
import { useToastStore } from "../stores/toast";
import { useUIStore } from "../stores/ui";

beforeEach(() => {
  refreshProxySettingsCache();
  useToastStore.setState({ toasts: [] });
  useUIStore.setState({ currentView: "feed", viewStack: [], pendingSettingsGroup: null });
});

// Vega connects to nothing when the saved proxy settings cannot be used: without
// this, the first thing anyone would see is relays that never connect.
describe("sayIfProxyUnusable", () => {
  it("says why nothing connects, until dismissed, and leads to the proxy setting", async () => {
    vi.mocked(invoke).mockRejectedValue("the proxy settings are damaged");
    await sayIfProxyUnusable();
    const [toast] = useToastStore.getState().toasts;
    expect(toast.message).toMatch(/can't use your saved proxy settings, so it isn't connecting to anything/);
    expect([toast.type, toast.autoCloseMs, toast.key]).toEqual(["error", null, PROXY_UNUSABLE_TOAST]);
    // Left up when Settings opens: it goes when the proxy is saved, or when dismissed.
    expect(toast.action?.keepOpen).toBe(true);
    toast.action?.run();
    expect(useUIStore.getState().currentView).toBe("settings");
    expect(useUIStore.getState().pendingSettingsGroup).toBe("advanced");
  });

  it("says nothing when the settings can be used, on or off", async () => {
    for (const saved of [{ enabled: false, url: "" }, { enabled: true, url: "socks5://127.0.0.1:9050" }]) {
      refreshProxySettingsCache();
      vi.mocked(invoke).mockResolvedValue(saved);
      await sayIfProxyUnusable();
    }
    expect(useToastStore.getState().toasts).toEqual([]);
  });
});
