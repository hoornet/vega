import { getProxySettings, ProxyUnusableError } from "./proxy";
import { useToastStore } from "../stores/toast";
import { useUIStore } from "../stores/ui";

export const PROXY_UNUSABLE_TOAST = "proxy-unusable";
export const PROXY_UNUSABLE_MESSAGE =
  "Vega can't use your saved proxy settings, so it isn't connecting to anything. Set the proxy again and save it, or save it off, then restart Vega.";

/**
 * Said at startup when the saved proxy settings cannot be used. The webview
 * was then built with a proxy that leads nowhere (`webview_proxy_url` in
 * lib.rs), so no relay connects, and without this nothing would say why.
 * Stays until dismissed or until the proxy is saved again: it is why
 * nothing on screen loads.
 */
export async function sayIfProxyUnusable(): Promise<void> {
  try {
    await getProxySettings();
  } catch (err) {
    if (!(err instanceof ProxyUnusableError)) return;
    useToastStore.getState().addToast(PROXY_UNUSABLE_MESSAGE, "error", {
      sticky: true,
      key: PROXY_UNUSABLE_TOAST,
      // Kept up after Open Settings: leaving Settings without saving leaves nothing loading, and this says why.
      action: { label: "Open Settings", keepOpen: true, run: () => useUIStore.getState().openSettings("advanced") },
    });
  }
}
