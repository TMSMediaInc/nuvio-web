import { Platform } from "../index.js";
import { getWebConfig } from "./webConfig.js";

// TV WebViews are CORS-exempt; a browser is not. When the web target has a
// same-origin proxy configured (NUVIO_WEB_PROXY_URL, served by the Nuvio Web
// server), cross-origin http(s) requests are rewritten to go through it.

function isCrossOrigin(url) {
  try {
    const parsed = new URL(url, globalThis.location?.href || "http://localhost/");
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    return parsed.origin !== globalThis.location?.origin;
  } catch (_) {
    return false;
  }
}

export function shouldProxyUrl(url) {
  if (!Platform.isWeb()) {
    return false;
  }
  const { proxyUrl } = getWebConfig();
  if (!proxyUrl) {
    return false;
  }
  const value = String(url || "");
  if (!value || value.startsWith(proxyUrl)) {
    return false;
  }
  return isCrossOrigin(value);
}

export function resolveWebProxyUrl(url) {
  if (!shouldProxyUrl(url)) {
    return url;
  }
  return `${getWebConfig().proxyUrl}${encodeURIComponent(String(url))}`;
}

// Requests to the Nuvio Web server itself (its own API, the pinned add-on, the
// proxy) must carry the session cookie; everything else stays credential-free.
export function shouldSendWebCredentials(url) {
  if (!Platform.isWeb()) {
    return false;
  }
  const value = String(url || "");
  if (!value) {
    return false;
  }
  if (value.startsWith("/") && !value.startsWith("//")) {
    return true;
  }
  try {
    return (
      new URL(value, globalThis.location?.href || "http://localhost/").origin ===
      globalThis.location?.origin
    );
  } catch (_) {
    return false;
  }
}
