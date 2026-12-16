import { invoke } from "@tauri-apps/api/core";
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";

export interface ProxySettings {
  enabled: boolean;
  url: string;
}

type TauriFetchInput = Parameters<typeof tauriFetch>[0];
type TauriFetchInit = Parameters<typeof tauriFetch>[1];
type TauriFetchInitWithProxy = NonNullable<TauriFetchInit> & {
  proxy?: {
    all?: string;
  };
};

let proxySettingsPromise: Promise<ProxySettings> | null = null;

/**
 * Upgrade `socks5://` to `socks5h://` for requests that go out through Rust.
 *
 * With plain `socks5`, the client resolves hostnames itself, so a user on Tor
 * still leaks every relay/media hostname to their DNS resolver. `socks5h` hands
 * the hostname to the proxy instead. reqwest — which backs both plugin-http and
 * the updater — supports it; the webview's `proxy_url` only documents `socks5`,
 * so the stored setting stays `socks5://` and this upgrade is applied per call.
 * See https://github.com/hoornet/vega/issues/11.
 */
export function remoteDnsProxyUrl(url: string): string {
  // In any case: `SOCKS5://` is the same scheme to reqwest, and missed here
  // it looked names up on this computer.
  return url.trim().replace(/^socks5:\/\//i, "socks5h://");
}

/**
 * Saved proxy settings that cannot be used: the file is damaged or cannot be
 * read, or the proxy is on with an address that is not valid. Until December
 * 2026 that was taken for "off", and someone on Tor went out in the open.
 * Now nothing is sent: the webview was built with a proxy that leads nowhere
 * (`webview_proxy_url` in lib.rs), and what goes out through here fails.
 */
export class ProxyUnusableError extends Error {
  constructor(readonly reason: string) {
    super("Vega can't use your saved proxy settings, so it isn't sending anything. Save them again in Settings, under Advanced.");
    this.name = "ProxyUnusableError";
  }
}

/**
 * The saved proxy settings. Rejects with `ProxyUnusableError` when they
 * cannot be used, never resolves to "off" for that. A rejection is not kept:
 * the next call asks again.
 */
export function getProxySettings(): Promise<ProxySettings> {
  if (!proxySettingsPromise) {
    const asking = invoke<ProxySettings | null>("get_proxy_settings").then(
      (settings) => {
        // The backend always answers with settings or an error. Anything else
        // is not "off" either.
        if (typeof settings?.enabled !== "boolean" || typeof settings.url !== "string") {
          throw new ProxyUnusableError("no proxy settings came back");
        }
        return settings;
      },
      (err: unknown) => { throw new ProxyUnusableError(String(err)); },
    );
    proxySettingsPromise = asking;
    asking.catch(() => {
      if (proxySettingsPromise === asking) proxySettingsPromise = null;
    });
  }
  return proxySettingsPromise;
}

export function refreshProxySettingsCache(): void {
  proxySettingsPromise = null;
}

export async function fetchWithProxy(input: TauriFetchInput, init?: TauriFetchInit): Promise<Response> {
  const settings = await getProxySettings();
  if (!settings.enabled) {
    return tauriFetch(input, init);
  }
  // On with no address: the backend refuses to save or hand out such a
  // setting, so this is only a guard. Never "no proxy".
  if (!settings.url.trim()) throw new ProxyUnusableError("the proxy is on with no address");

  const proxiedInit: TauriFetchInitWithProxy = {
    ...(init ?? {}),
    proxy: { all: remoteDnsProxyUrl(settings.url) },
  };
  return tauriFetch(input, proxiedInit);
}
