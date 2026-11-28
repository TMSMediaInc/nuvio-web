import { getWebConfig } from "./webConfig.js";
import { createPlaybackProxyRedirectTrace } from "../playbackProxyRedirectTrace.js";

// Stream relay for the web target. Uses the same URL grammar as the TV
// companion proxies (`/relay/d=<origin>&h=<Name>:<value>&nuvioTrace=<id>/<path>`)
// so the player's redirect tracing and adaptive request routing stay unchanged.
// The Nuvio Web server serves it: header injection for plain streams now,
// remux/transcode decisions later.

const HOP_BY_HOP_HEADERS = new Set(["connection", "content-length", "host", "range", "transfer-encoding"]);

function normalizeHeaderEntries(headers = {}) {
  if (!headers || typeof headers !== "object") {
    return [];
  }
  return Object.entries(headers)
    .map(([key, value]) => [String(key || "").trim(), String(value ?? "").trim()])
    .filter(([key, value]) => key && value)
    .filter(([key]) => !HOP_BY_HOP_HEADERS.has(key.toLowerCase()))
    .filter(([key, value]) => !key.includes("\r") && !key.includes("\n") && !value.includes("\r") && !value.includes("\n"));
}

function parseHttpUrl(value = "") {
  try {
    const parsed = new URL(String(value || "").trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed;
  } catch (_) {
    return null;
  }
}

export function getWebRelayBaseUrl() {
  const { relayUrl } = getWebConfig();
  if (!relayUrl) {
    return "";
  }
  try {
    return new URL(relayUrl, globalThis.location?.href || "http://localhost/").toString().replace(/\/+$/, "");
  } catch (_) {
    return "";
  }
}

export function isWebRelayUrl(value = "") {
  const base = getWebRelayBaseUrl();
  return Boolean(base) && String(value || "").startsWith(`${base}/`);
}

export function buildWebRelayUrl(baseUrl, sourceUrl, headers = {}, traceId = null) {
  const source = parseHttpUrl(sourceUrl);
  if (!baseUrl || !source) {
    return "";
  }
  const options = new URLSearchParams();
  options.set("d", `${source.protocol}//${source.host}`);
  if (/^[0-9a-f]{32}$/.test(traceId || "")) options.set("nuvioTrace", traceId);
  normalizeHeaderEntries(headers).forEach(([key, value]) => {
    options.append("h", `${key}:${encodeURIComponent(value)}`);
  });
  return `${baseUrl}/${options.toString()}${source.pathname || "/"}${source.search}`;
}

export const WebPlaybackProxy = {
  isAvailable() {
    return Boolean(getWebRelayBaseUrl());
  },

  requiresProxy(sourceUrl = "", headers = {}) {
    return Boolean(
      this.isAvailable() && parseHttpUrl(sourceUrl) && !isWebRelayUrl(sourceUrl) && normalizeHeaderEntries(headers).length > 0
    );
  },

  async resolve(sourceUrl = "", headers = {}) {
    const originalUrl = String(sourceUrl || "").trim();
    if (!this.requiresProxy(originalUrl, headers)) {
      return { status: "not-required", url: originalUrl, proxied: false };
    }
    const baseUrl = getWebRelayBaseUrl();
    const redirectTrace = createPlaybackProxyRedirectTrace(baseUrl);
    const proxyUrl = buildWebRelayUrl(baseUrl, originalUrl, headers, redirectTrace?.id);
    if (!proxyUrl) {
      return {
        status: "unavailable",
        url: originalUrl,
        proxied: false,
        detail: "web relay URL could not be built"
      };
    }
    return {
      status: "success",
      url: proxyUrl,
      proxied: true,
      redirectReportUrl: redirectTrace?.reportUrl || null,
      baseUrl,
      headerNames: normalizeHeaderEntries(headers).map(([key]) => key)
    };
  }
};
