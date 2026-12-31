// Outbound HTTP for the proxy, plugin egress, track probing and the stream
// relay. Every target is resolved first and rejected when it points at a
// loopback, private, link-local, CGNAT, multicast or unspecified address, and
// the connection is pinned to the resolved address so a DNS rebind between
// lookup and connect cannot redirect it. Sources use many ports, so
// 80, 443 and everything from 1024 up are allowed; the rest belong to mail, SSH and the like.
// ALLOW_PRIVATE_TARGETS lifts these rules (local development).
import dns from "node:dns/promises";
import net from "node:net";
import {
  Agent,
  fetch as undiciFetch,
  type Dispatcher,
  type RequestInit,
  type Response
} from "undici";

export class EgressError extends Error {
  constructor(
    message: string,
    public readonly status: number = 400
  ) {
    super(message);
    this.name = "EgressError";
  }
}

export interface EgressOptions {
  allowPrivate?: boolean;
  timeoutMs?: number;
  maxRedirects?: number;
  followRedirects?: boolean;
}

export interface ResolvedTarget {
  url: URL;
  address: string;
  family: 4 | 6;
  // Every validated address; the connector tries them in order (Happy
  // Eyeballs) so a host that lists ::1 before 127.0.0.1 still connects.
  addresses: Array<{ address: string; family: 4 | 6 }>;
}

const PRIVATE_V4 = [
  [0x00000000, 0xff000000], // 0.0.0.0/8
  [0x0a000000, 0xff000000], // 10/8
  [0x64400000, 0xffc00000], // 100.64/10 (CGNAT)
  [0x7f000000, 0xff000000], // 127/8
  [0xa9fe0000, 0xffff0000], // 169.254/16
  [0xac100000, 0xfff00000], // 172.16/12
  [0xc0000000, 0xffffff00], // 192.0.0/24
  [0xc0000200, 0xffffff00], // 192.0.2/24 (TEST-NET-1)
  [0xc0a80000, 0xffff0000], // 192.168/16
  [0xc6120000, 0xfffe0000], // 198.18/15
  [0xc6336400, 0xffffff00], // 198.51.100/24
  [0xcb007100, 0xffffff00], // 203.0.113/24
  [0xe0000000, 0xe0000000] // 224/3 (multicast + reserved + broadcast)
];

function ipv4ToInt(address: string): number {
  return address.split(".").reduce((acc, part) => ((acc << 8) + Number(part)) >>> 0, 0) >>> 0;
}

export function isPrivateAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) {
    const value = ipv4ToInt(address);
    return PRIVATE_V4.some(([base, mask]) => (value & mask) >>> 0 === base);
  }
  if (family === 6) {
    const lower = address.toLowerCase();
    if (lower === "::" || lower === "::1") return true;
    if (lower.startsWith("::ffff:")) {
      const mapped = lower.slice(7);
      return net.isIP(mapped) === 4 ? isPrivateAddress(mapped) : true;
    }
    if (
      lower.startsWith("fe8") ||
      lower.startsWith("fe9") ||
      lower.startsWith("fea") ||
      lower.startsWith("feb")
    )
      return true; // link-local
    if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // ULA
    if (lower.startsWith("ff")) return true; // multicast
    if (lower.startsWith("2001:db8")) return true; // documentation
    if (lower.startsWith("64:ff9b")) return true; // NAT64 (could map to private v4)
    return false;
  }
  return true;
}

export function parseHttpUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(String(value || ""));
  } catch (_) {
    throw new EgressError("invalid url");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new EgressError("only http(s) targets are allowed");
  }
  if (url.username || url.password) {
    throw new EgressError("credentials in url are not allowed");
  }
  return url;
}

export async function resolveTarget(
  value: string,
  options: EgressOptions = {}
): Promise<ResolvedTarget> {
  const url = parseHttpUrl(value);
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  if (!options.allowPrivate && port !== 80 && port !== 443 && port < 1024) {
    throw new EgressError("this port is not allowed");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  let address = hostname;
  let family = net.isIP(hostname) as 0 | 4 | 6;
  let addresses: Array<{ address: string; family: 4 | 6 }> = [];
  if (!family) {
    let records: { address: string; family: number }[];
    try {
      records = await dns.lookup(hostname, { all: true, verbatim: true });
    } catch (_) {
      throw new EgressError("host could not be resolved", 502);
    }
    if (!records.length) throw new EgressError("host could not be resolved", 502);
    if (!options.allowPrivate && records.some((record) => isPrivateAddress(record.address))) {
      throw new EgressError("target resolves to a private address", 403);
    }
    // Prefer IPv4 first: most home networks and Docker bridges are v4-only.
    const ordered = [...records].sort((a, b) => a.family - b.family);
    addresses = ordered.map((record) => ({
      address: record.address,
      family: record.family === 6 ? 6 : 4
    }));
    address = addresses[0].address;
    family = addresses[0].family;
  } else if (!options.allowPrivate && isPrivateAddress(hostname)) {
    throw new EgressError("private addresses are not allowed", 403);
  }
  const resolvedFamily: 4 | 6 = family === 6 ? 6 : 4;
  if (!addresses.length) addresses = [{ address, family: resolvedFamily }];
  return { url, address, family: resolvedFamily, addresses };
}

const dispatchers = new Map<string, Dispatcher>();

// One agent per pinned address so the socket really connects to what we
// validated; TLS still verifies against the hostname (servername).
export function pinnedDispatcher(target: ResolvedTarget, timeoutMs: number): Dispatcher {
  const key = `${target.addresses.map((entry) => entry.address).join(",")}|${timeoutMs}`;
  let agent = dispatchers.get(key);
  if (!agent) {
    agent = new Agent({
      connect: {
        lookup: (_hostname, _opts, callback) =>
          callback(
            null,
            target.addresses.map((entry) => ({ ...entry }))
          ),
        autoSelectFamily: true,
        timeout: timeoutMs
      },
      connections: 16,
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs
    });
    if (dispatchers.size > 256) {
      const [oldestKey] = dispatchers.keys();
      dispatchers
        .get(oldestKey)
        ?.close()
        .catch(() => null);
      dispatchers.delete(oldestKey);
    }
    dispatchers.set(key, agent);
  }
  return agent;
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "cookie",
  "set-cookie"
]);

export function sanitizeRequestHeaders(
  headers: Record<string, string | string[] | undefined>,
  extra: Record<string, string> = {}
) {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower) || value == null) continue;
    out[lower] = Array.isArray(value) ? value.join(", ") : String(value);
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value != null && !HOP_BY_HOP.has(key.toLowerCase())) out[key.toLowerCase()] = String(value);
  }
  return out;
}

// fetch() with per-hop validation: redirects are followed manually so each
// Location is checked, and Authorization never crosses origins.
export type SafeFetchInit = Omit<RequestInit, "headers"> & { headers?: Record<string, string> };

export async function safeFetch(
  value: string,
  init: SafeFetchInit = {},
  options: EgressOptions = {}
): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxRedirects = options.maxRedirects ?? 5;
  let current = value;
  let headers: Record<string, string> = { ...(init.headers || {}) };
  let method = init.method || "GET";
  let body = init.body;
  const origin = parseHttpUrl(value).origin;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const target = await resolveTarget(current, options);
    const response = await undiciFetch(target.url, {
      ...init,
      method,
      body,
      headers,
      redirect: "manual",
      dispatcher: pinnedDispatcher(target, timeoutMs),
      signal: init.signal ?? AbortSignal.timeout(timeoutMs)
    });
    const status = response.status;
    const location = response.headers.get("location");
    if (options.followRedirects === false || ![301, 302, 303, 307, 308].includes(status) || !location) {
      return response;
    }
    await response.body?.cancel().catch(() => null);
    if (hop === maxRedirects) throw new EgressError("too many redirects", 502);
    current = new URL(location, target.url).toString();
    if (parseHttpUrl(current).origin !== origin) {
      const { authorization: _authorization, cookie: _cookie, ...rest } = headers;
      headers = rest;
    }
    if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
      method = "GET";
      body = undefined;
    }
  }
  throw new EgressError("too many redirects", 502);
}
