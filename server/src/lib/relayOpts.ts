// Relay URL grammar shared with the TV companion proxies and the web client
// (js/platform/web/webPlaybackProxy.js):
//
//   /relay/<opts>/<path>?<query>
//
// <opts> is a URLSearchParams string: `d=<scheme://host[:port]>` names the
// source origin, each `h=<Name>:<encodeURIComponent(value)>` is a header to
// send upstream (the value is URL-encoded once more inside the param so a
// legitimate `&d=` in, say, an embed Referer survives the query-string parse),
// and `nuvioTrace=<32 hex>` tags the request for the redirect report:
//
//   /relay/nuvioReport=1&nuvioTrace=<id>/
//
// The source URL is `d + "/" + path + query`. Everything here is pure so it
// can be unit-tested without a server.

export const MAX_RELAY_HEADERS = 16;
export const MAX_RELAY_HEADER_VALUE = 4096;
export const RELAY_PREFIX = "/relay";

const TRACE_ID = /^[0-9a-f]{32}$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
// Never let the client pick these for the upstream request: the egress layer
// sets host/content-length itself and cookies must never cross origins.
const BLOCKED_HEADERS = new Set([
  "host",
  "cookie",
  "set-cookie",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
  "te",
  "trailer",
  "proxy-authorization",
  "proxy-authenticate",
  "accept-encoding"
]);

export class RelayOptsError extends Error {
  constructor(
    message: string,
    public readonly status: number = 400
  ) {
    super(message);
    this.name = "RelayOptsError";
  }
}

export interface RelayOpts {
  /** The raw (still percent-encoded) opts segment, re-usable as-is in child URLs. */
  raw: string;
  /** Source origin, e.g. "https://cdn.example.com:8443". Empty for a report request. */
  origin: string;
  headers: Record<string, string>;
  traceId: string | null;
  report: boolean;
  /** `nuvioMode=remux` is appended by the probe so the relay remuxes without re-probing. */
  mode: "remux" | null;
}

export interface RelayRequest {
  opts: RelayOpts;
  /** Path + query exactly as the client wrote it (no re-encoding). */
  pathAndQuery: string;
  /** Fully reconstructed upstream URL. */
  sourceUrl: string;
}

export function isTraceId(value: unknown): value is string {
  return typeof value === "string" && TRACE_ID.test(value);
}

/**
 * Splits a raw relay request URL (as the HTTP request line carries it) into
 * the opts segment and the remainder. `prefix` is e.g. "/relay" or
 * "/relay/probe". Returns null when the URL is not under the prefix.
 */
export function splitRelayUrl(
  rawUrl: string,
  prefix = RELAY_PREFIX
): { rawOpts: string; pathAndQuery: string } | null {
  const url = String(rawUrl || "");
  const head = `${prefix}/`;
  if (!url.startsWith(head)) return null;
  const rest = url.slice(head.length);
  const queryAt = rest.indexOf("?");
  const pathPart = queryAt >= 0 ? rest.slice(0, queryAt) : rest;
  const query = queryAt >= 0 ? rest.slice(queryAt) : "";
  const slash = pathPart.indexOf("/");
  const rawOpts = slash >= 0 ? pathPart.slice(0, slash) : pathPart;
  const path = slash >= 0 ? pathPart.slice(slash) : "/";
  if (!rawOpts) return null;
  return { rawOpts, pathAndQuery: `${path}${query}` };
}

function decodeHeaderValue(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch (_) {
    return value;
  }
}

/** Parses the opts segment (raw, percent-encoded) into origin/headers/trace. */
export function parseRelayOpts(rawOpts: string): RelayOpts {
  const raw = String(rawOpts || "");
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(raw);
  } catch (_) {
    throw new RelayOptsError("invalid relay options");
  }
  const traceValue = params.get("nuvioTrace");
  const traceId = isTraceId(traceValue) ? traceValue : null;
  const report = params.get("nuvioReport") === "1";
  const mode = params.get("nuvioMode") === "remux" ? "remux" : null;
  const destination = String(params.get("d") || "").trim();

  if (report) {
    if (destination) throw new RelayOptsError("report requests take no destination");
    return { raw, origin: "", headers: {}, traceId, report: true, mode: null };
  }
  if (!destination) throw new RelayOptsError("missing destination (d=)");
  let origin: URL;
  try {
    origin = new URL(destination);
  } catch (_) {
    throw new RelayOptsError("invalid destination");
  }
  if (origin.protocol !== "http:" && origin.protocol !== "https:") {
    throw new RelayOptsError("only http(s) destinations are allowed");
  }
  if (origin.username || origin.password)
    throw new RelayOptsError("credentials in destination are not allowed");
  if (origin.pathname !== "/" || origin.search || origin.hash) {
    throw new RelayOptsError("destination must be an origin");
  }

  const entries = params.getAll("h");
  if (entries.length > MAX_RELAY_HEADERS) throw new RelayOptsError("too many headers");
  const headers: Record<string, string> = {};
  for (const entry of entries) {
    const colon = entry.indexOf(":");
    if (colon <= 0) throw new RelayOptsError("malformed header option");
    const name = entry.slice(0, colon).trim();
    const value = decodeHeaderValue(entry.slice(colon + 1)).trim();
    if (!HEADER_NAME.test(name)) throw new RelayOptsError("invalid header name");
    if (BLOCKED_HEADERS.has(name.toLowerCase())) continue;
    if (!value) continue;
    if (value.length > MAX_RELAY_HEADER_VALUE) throw new RelayOptsError("header value too long");
    if (/[\r\n\0]/.test(value)) throw new RelayOptsError("invalid header value");
    headers[name] = value;
  }
  return { raw, origin: origin.origin, headers, traceId, report: false, mode };
}

/** Parses a full raw request URL into opts + reconstructed source URL. */
export function parseRelayRequest(rawUrl: string, prefix = RELAY_PREFIX): RelayRequest {
  const split = splitRelayUrl(rawUrl, prefix);
  if (!split) throw new RelayOptsError("not a relay url", 404);
  const opts = parseRelayOpts(split.rawOpts);
  const pathAndQuery = split.pathAndQuery.startsWith("/")
    ? split.pathAndQuery
    : `/${split.pathAndQuery}`;
  const sourceUrl = opts.report ? "" : `${opts.origin}${pathAndQuery}`;
  if (!opts.report) {
    try {
      // Reject anything the URL parser would normalise into a different host.
      const check = new URL(sourceUrl);
      if (check.origin !== opts.origin) throw new Error("origin mismatch");
    } catch (_) {
      throw new RelayOptsError("invalid source url");
    }
  }
  return { opts, pathAndQuery, sourceUrl };
}

/**
 * Builds a relay URL (path only, same origin as the app) for `targetUrl`,
 * keeping every option of `opts` (headers, trace) but pointing `d` at the
 * target's origin. Mirrors the client's buildWebRelayUrl.
 */
export function buildRelayUrl(opts: RelayOpts, targetUrl: string, prefix = RELAY_PREFIX): string {
  const target = new URL(targetUrl);
  const params = new URLSearchParams(opts.raw);
  params.set("d", target.origin);
  params.delete("nuvioReport");
  return `${prefix}/${params.toString()}${target.pathname || "/"}${target.search}`;
}

/** Returns the raw opts segment with `nuvioMode=<mode>` set (used by the probe). */
export function withRelayMode(rawOpts: string, mode: "remux" | null): string {
  const params = new URLSearchParams(rawOpts);
  if (mode) params.set("nuvioMode", mode);
  else params.delete("nuvioMode");
  return params.toString();
}

const PLAYLIST_TYPES = [
  "application/vnd.apple.mpegurl",
  "application/x-mpegurl",
  "audio/mpegurl",
  "audio/x-mpegurl",
  "vnd.apple.mpegurl"
];

export function looksLikePlaylist(
  contentType: string | null | undefined,
  finalUrl: string
): boolean {
  const type = String(contentType || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (type && PLAYLIST_TYPES.includes(type)) return true;
  try {
    return /\.m3u8?$/i.test(new URL(finalUrl).pathname);
  } catch (_) {
    return false;
  }
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch (_) {
    return false;
  }
}

// Tags whose attribute list carries a URI="..." that the player fetches.
const URI_ATTRIBUTE_TAGS =
  /^#EXT-X-(KEY|SESSION-KEY|MAP|MEDIA|I-FRAME-STREAM-INF|PART|PRELOAD-HINT|RENDITION-REPORT|SESSION-DATA):/i;

/**
 * Rewrites every URI in an HLS playlist (segments, child playlists, keys,
 * init sections, alternate renditions) so the player requests it through the
 * relay with the same options. `playlistUrl` is the final URL the playlist was
 * fetched from (after redirects); relative URIs resolve against it.
 */
export function rewritePlaylist(
  body: string,
  playlistUrl: string,
  opts: RelayOpts,
  prefix = RELAY_PREFIX
): string {
  const base = new URL(playlistUrl);
  const toRelay = (uri: string): string => {
    const trimmed = uri.trim();
    if (!trimmed || trimmed.startsWith("data:")) return uri;
    let absolute: string;
    try {
      absolute = new URL(trimmed, base).toString();
    } catch (_) {
      return uri;
    }
    if (!isHttpUrl(absolute)) return uri;
    return buildRelayUrl(opts, absolute, prefix);
  };
  const lines = body.split(/\r?\n/);
  const out = lines.map((line) => {
    if (!line.trim()) return line;
    if (line.startsWith("#")) {
      if (!URI_ATTRIBUTE_TAGS.test(line)) return line;
      return line.replace(/URI="([^"]*)"/g, (_match, uri: string) => `URI="${toRelay(uri)}"`);
    }
    return toRelay(line);
  });
  return out.join("\n");
}
