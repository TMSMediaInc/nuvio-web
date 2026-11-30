import { getWebConfig } from "./webConfig.js";
import { createPlaybackProxyRedirectTrace } from "../playbackProxyRedirectTrace.js";

// Stream relay for the web target. Uses the same URL grammar as the TV
// companion proxies (`/relay/d=<origin>&h=<Name>:<value>&nuvioTrace=<id>/<path>`)
// so the player's redirect tracing and adaptive request routing stay unchanged.
// The Nuvio Web server serves it: header injection and pass-through for
// browser-playable streams, an on-demand HLS session (video copied or
// re-encoded, every audio track as a switchable rendition, text subtitles as
// WebVTT) for the rest. `/relay/probe/...` tells the client which it gets.

const HOP_BY_HOP_HEADERS = new Set(["connection", "content-length", "host", "range", "transfer-encoding"]);

// Adaptive manifests are played by hls.js / dash.js and only need header
// injection; every other remote file is probed, because the extension says
// nothing about the audio codec inside (an .mp4 with AC3 or EAC3 plays
// silently in Chrome and Firefox).
const MANIFEST_EXTENSIONS = /\.(?:m3u8|m3u|mpd|ism|isml)(?:$|[?#])/i;
const PROBE_TIMEOUT_MS = 25000;

let cachedCaps = null;
let keepAliveTimer = null;
// The server drops an HLS session RELAY_SESSION_IDLE_MS after its last
// request; hls.js stops asking once the file is buffered or playback is
// paused, so the player pings the master playlist while it is open.
const KEEP_ALIVE_INTERVAL_MS = 30000;

function stopKeepAlive() {
  if (keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

function startKeepAlive(masterUrl) {
  stopKeepAlive();
  keepAliveTimer = setInterval(() => {
    fetch(masterUrl, { credentials: "include", cache: "no-store" })
      .then((response) => {
        if (response.status === 404) {
          stopKeepAlive();
        }
      })
      .catch(() => {});
  }, KEEP_ALIVE_INTERVAL_MS);
}

// What this browser decodes on its own, so the relay copies instead of
// re-encoding: HEVC (Safari, Chrome with hardware decoding) and Dolby Digital
// in MP4 (Safari).
export function detectBrowserCaps() {
  if (cachedCaps) {
    return cachedCaps;
  }
  const caps = [];
  try {
    const video = globalThis.document?.createElement?.("video");
    const canPlay = (type) => Boolean(video?.canPlayType?.(type));
    const mseSupports = (type) => {
      try {
        return Boolean(globalThis.MediaSource?.isTypeSupported?.(type));
      } catch (_) {
        return false;
      }
    };
    if (
      mseSupports('video/mp4; codecs="hvc1.1.6.L120.B0"') ||
      mseSupports('video/mp4; codecs="hev1.1.6.L120.B0"') ||
      canPlay('video/mp4; codecs="hvc1.1.6.L120.B0"')
    ) {
      caps.push("hevc");
    }
    if (canPlay('audio/mp4; codecs="ac-3"')) {
      caps.push("ac3");
    }
    if (canPlay('audio/mp4; codecs="ec-3"')) {
      caps.push("eac3");
    }
  } catch (_) {
    // Feature detection failed: the relay assumes the lowest common denominator.
  }
  cachedCaps = caps;
  return caps;
}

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
  const caps = detectBrowserCaps();
  if (caps.length) options.set("nuvioCaps", caps.join(","));
  normalizeHeaderEntries(headers).forEach(([key, value]) => {
    options.append("h", `${key}:${encodeURIComponent(value)}`);
  });
  return `${baseUrl}/${options.toString()}${source.pathname || "/"}${source.search}`;
}

function isSameOrigin(sourceUrl = "") {
  try {
    return new URL(sourceUrl).origin === globalThis.location?.origin;
  } catch (_) {
    return false;
  }
}

function needsProbe(sourceUrl = "", headers = {}) {
  if (normalizeHeaderEntries(headers).length > 0) {
    return true;
  }
  // The library serves its own browser-ready MP4s; manifests go to hls.js/dash.js.
  return !isSameOrigin(sourceUrl) && !MANIFEST_EXTENSIONS.test(String(sourceUrl || ""));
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

  /** Stops the HLS session keep-alive (the player tore the stream down). */
  release() {
    stopKeepAlive();
  },

  async resolve(sourceUrl = "", headers = {}) {
    stopKeepAlive();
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
      const masterUrl = new URL(probe.url, globalThis.location?.href || baseUrl).toString();
      startKeepAlive(masterUrl);
      return {
        status: "success",
        url: masterUrl,
        proxied: true,
        relayMode: "hls",
        videoMode: probe.videoMode || null,
        sourceType: "application/vnd.apple.mpegurl",
        redirectReportUrl: null,
        baseUrl,
        headerNames
      };
    }
    if (!headerNames.length && (probe?.mode === "direct" || !probe)) {
      // Browser-playable (or unknown) and nothing to inject: play the source
      // directly, as the TV apps do.
      return { status: "not-required", url: originalUrl, proxied: false, relayMode: "direct" };
    }
    return {
      status: "success",
      url: proxyUrl,
      proxied: true,
      relayMode: "direct",
      sourceType: null,
      redirectReportUrl: redirectTrace?.reportUrl || null,
      baseUrl,
      headerNames
    };
  }
};
