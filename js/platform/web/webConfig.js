// Runtime configuration for the web platform target. Values come from
// dist-web/web.env.js (window.__NUVIO_WEB__), which the Nuvio Web server
// generates in production and scripts/package-web.mjs writes for local builds.

function readString(value) {
  return String(value ?? "").trim();
}

function readBoolean(value, fallback = false) {
  const normalized = readString(value).toLowerCase();
  if (!normalized) return fallback;
  return /^(1|true|yes|on)$/.test(normalized);
}

function readList(value) {
  return readString(value)
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

let cached = null;

export function getWebConfig() {
  if (cached) {
    return cached;
  }
  const raw = globalThis.__NUVIO_WEB__ || {};
  cached = Object.freeze({
    proxyUrl: readString(raw.NUVIO_WEB_PROXY_URL),
    relayUrl: readString(raw.NUVIO_WEB_RELAY_URL).replace(/\/+$/, ""),
    pluginFetchUrl: readString(raw.NUVIO_WEB_PLUGIN_FETCH_URL).replace(/\/+$/, ""),
    sessionUrl: readString(raw.NUVIO_WEB_SESSION_URL),
    // "cloud": stock Nuvio account sign-in and sync; "local": account-less sync
    // against the Nuvio Web server (the default for dev builds without a mode).
    syncMode: readString(raw.NUVIO_WEB_SYNC_MODE).toLowerCase() === "cloud" ? "cloud" : "local",
    logoutUrl: readString(raw.NUVIO_WEB_LOGOUT_URL),
    builtInAddonUrls: readList(raw.NUVIO_WEB_BUILTIN_ADDON_URLS),
    updateCheck: readBoolean(raw.NUVIO_WEB_UPDATE_CHECK, false)
  });
  return cached;
}

export function resetWebConfigForTests() {
  cached = null;
}
