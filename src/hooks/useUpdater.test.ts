import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@tauri-apps/plugin-updater", () => ({ check: vi.fn() }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: vi.fn() }));
vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));

import { invoke } from "@tauri-apps/api/core";
import { check } from "@tauri-apps/plugin-updater";
import { checkForUpdate } from "./useUpdater";
import { ProxyUnusableError, refreshProxySettingsCache } from "../lib/proxy";

// The update check runs by itself at every start, so it goes out through the
// proxy or not at all.
describe("the update check and the proxy", () => {
  beforeEach(() => {
    refreshProxySettingsCache();
    vi.mocked(check).mockReset().mockResolvedValue(null);
  });

  it("is not made when the saved proxy settings cannot be used", async () => {
    vi.mocked(invoke).mockReset().mockRejectedValue("the proxy settings are damaged (line 1, column 14)");
    await expect(checkForUpdate()).rejects.toBeInstanceOf(ProxyUnusableError);
    expect(check).not.toHaveBeenCalled();
  });

  it("goes through the proxy, with the proxy looking names up", async () => {
    vi.mocked(invoke).mockReset().mockResolvedValue({ enabled: true, url: "socks5://127.0.0.1:9050" });
    await checkForUpdate();
    expect(check).toHaveBeenCalledWith({ proxy: "socks5h://127.0.0.1:9050" });
  });

  it("goes straight out when no proxy is on", async () => {
    vi.mocked(invoke).mockReset().mockResolvedValue({ enabled: false, url: "" });
    await checkForUpdate();
    expect(check).toHaveBeenCalledWith();
  });
});
