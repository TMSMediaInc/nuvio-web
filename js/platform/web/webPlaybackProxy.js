import { getWebConfig } from "./webConfig.js";
import { createPlaybackProxyRedirectTrace } from "../playbackProxyRedirectTrace.js";

// Stream relay for the web target. Uses the same URL grammar as the TV
// companion proxies (`/relay/d=<origin>&h=<Name>:<value>&nuvioTrace=<id>/<path>`)
// so the player's redirect tracing and adaptive request routing stay unchanged.
// The Nuvio Web server serves it: header injection and pass-through for
// browser-playable streams, remux to MP4 or transcode to HLS for the rest.
// `/relay/probe/...` tells the client which of those it will get.

const HOP_BY_HOP_HEADERS = new Set(["connection", "content-length", "host", "range", "transfer-encoding"]);

// Containers a browser <video> cannot open natively: the relay remuxes or
// transcodes them, so these always go through the probe.
const PROBE_EXTENSIONS = /\.(?:mkv|avi|wmv|flv|ts|m2ts|mts|mpg|mpeg|vob|divx|rm|rmvb|asf|ogm)(?:$|[?#])/i;
const PROBE_TIMEOUT_MS = 25000;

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

function needsProbe(sourceUrl = "", headers = {}) {
  return normalizeHeaderEntries(headers).length > 0 || PROBE_EXTENSIONS.test(String(sourceUrl || ""));
}

export const WebPlaybackProxy = {
  isAvailable() {
    return Boolean(getWebRelayBaseUrl());
  },

  requiresProxy(sourceUrl = "", headers = {}) {
    return Boolean(this.isAvailable() && parseHttpUrl(sourceUrl) && !isWebRelayUrl(sourceUrl) && needsProbe(sourceUrl, headers));
  },

  async probe(relayUrl) {
    const probeUrl = relayUrl.replace(/\/relay\//, "/relay/probe/");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    try {
      const response = await fetch(probeUrl, { credentials: "include", signal: controller.signal });
      if (!response.ok) {
        return null;
      }
      return await response.json();
    } catch (_) {
      return null;
    } finally {
      clearTimeout(timer);
    }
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
    const probe = await this.probe(proxyUrl);
    const headerNames = normalizeHeaderEntries(headers).map(([key]) => key);
    if (probe?.mode === "hls" && probe.url) {
      return {
        status: "success",
        url: new URL(probe.url, globalThis.location?.href || baseUrl).toString(),
        proxied: true,
        relayMode: "hls",
        sourceType: "application/vnd.apple.mpegurl",
        redirectReportUrl: null,
        baseUrl,
        headerNames
      };
    }
    if (probe?.mode === "direct" && !headerNames.length) {
      // Browser-playable and nothing to inject: play the source directly.
      return { status: "not-required", url: originalUrl, proxied: false, relayMode: "direct" };
    }
    const relayedUrl =
      probe?.mode === "remux" && probe.url ? new URL(probe.url, globalThis.location?.href || baseUrl).toString() : proxyUrl;
    return {
      status: "success",
      url: relayedUrl,
      proxied: true,
      relayMode: probe?.mode || "direct",
      sourceType: probe?.mode === "remux" ? "video/mp4" : null,
      redirectReportUrl: redirectTrace?.reportUrl || null,
      baseUrl,
      headerNames
    };
  }
};
