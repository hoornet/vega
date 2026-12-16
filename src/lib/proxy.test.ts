import { describe, it, expect, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));

const { remoteDnsProxyUrl } = await import("./proxy");

describe("remoteDnsProxyUrl", () => {
  it("upgrades socks5 to socks5h so the proxy resolves DNS", () => {
    expect(remoteDnsProxyUrl("socks5://127.0.0.1:9050")).toBe("socks5h://127.0.0.1:9050");
  });

  it("leaves an already-remote socks5h url alone", () => {
    expect(remoteDnsProxyUrl("socks5h://127.0.0.1:9050")).toBe("socks5h://127.0.0.1:9050");
  });

  it("leaves http proxies alone — they already resolve remotely", () => {
    expect(remoteDnsProxyUrl("http://127.0.0.1:8118")).toBe("http://127.0.0.1:8118");
  });

  it("trims surrounding whitespace", () => {
    expect(remoteDnsProxyUrl("  socks5://127.0.0.1:9050  ")).toBe("socks5h://127.0.0.1:9050");
  });

  it("only rewrites the scheme, not a host that mentions it", () => {
    expect(remoteDnsProxyUrl("http://socks5.example:8118")).toBe("http://socks5.example:8118");
  });

  it("upgrades socks5 written in capitals too: it is the same scheme to reqwest", () => {
    expect(remoteDnsProxyUrl("SOCKS5://127.0.0.1:9050")).toBe("socks5h://127.0.0.1:9050");
    expect(remoteDnsProxyUrl("Socks5://127.0.0.1:9050")).toBe("socks5h://127.0.0.1:9050");
  });
});

// Saved proxy settings that cannot be used were taken for "off" until
// December 2026, and everything went out without the proxy.
describe("saved proxy settings that cannot be used", () => {
  it("reject, are never taken for off, and are asked for again next time", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    const { fetch } = await import("@tauri-apps/plugin-http");
    const { getProxySettings, fetchWithProxy, refreshProxySettingsCache, ProxyUnusableError } = await import("./proxy");
    refreshProxySettingsCache();
    vi.mocked(invoke).mockReset().mockRejectedValue("the proxy settings are damaged: EOF while parsing");
    vi.mocked(fetch).mockReset();

    await expect(getProxySettings()).rejects.toBeInstanceOf(ProxyUnusableError);
    await expect(fetchWithProxy("https://example.com/")).rejects.toBeInstanceOf(ProxyUnusableError);
    expect(fetch).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledTimes(2); // the rejection was not kept

    // Saved again: the next call reads the new settings and goes out through the proxy.
    vi.mocked(invoke).mockResolvedValue({ enabled: true, url: "socks5://127.0.0.1:9050" });
    await fetchWithProxy("https://example.com/");
    expect(fetch).toHaveBeenCalledWith("https://example.com/", { proxy: { all: "socks5h://127.0.0.1:9050" } });
  });

  it("on with no address sends nothing, and never goes out without the proxy", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    const { fetch } = await import("@tauri-apps/plugin-http");
    const { fetchWithProxy, refreshProxySettingsCache, ProxyUnusableError } = await import("./proxy");
    refreshProxySettingsCache();
    vi.mocked(invoke).mockReset().mockResolvedValue({ enabled: true, url: "  " });
    vi.mocked(fetch).mockReset();
    await expect(fetchWithProxy("https://example.com/")).rejects.toBeInstanceOf(ProxyUnusableError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("an answer that is not settings is not off either", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    const { fetch } = await import("@tauri-apps/plugin-http");
    const { fetchWithProxy, refreshProxySettingsCache, ProxyUnusableError } = await import("./proxy");
    for (const answer of [null, undefined, {}, { enabled: "false", url: "" }]) {
      refreshProxySettingsCache();
      vi.mocked(invoke).mockReset().mockResolvedValue(answer);
      vi.mocked(fetch).mockReset();
      await expect(fetchWithProxy("https://example.com/")).rejects.toBeInstanceOf(ProxyUnusableError);
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it("off is off: straight out, as before", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    const { fetch } = await import("@tauri-apps/plugin-http");
    const { fetchWithProxy, refreshProxySettingsCache } = await import("./proxy");
    refreshProxySettingsCache();
    vi.mocked(invoke).mockReset().mockResolvedValue({ enabled: false, url: "" });
    vi.mocked(fetch).mockReset();
    await fetchWithProxy("https://example.com/");
    expect(fetch).toHaveBeenCalledWith("https://example.com/", undefined);
  });
});
