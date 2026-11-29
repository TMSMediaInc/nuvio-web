// HTTP egress for Nuvio JS plugins under /plugin.
//
// Plugins run in a browser Worker (QuickJS); their guest fetch() is bridged
// to the main thread, which POSTs the validated payload to /plugin/fetch via
// js/platform/web/webPluginService.js. This mirrors the TV reference
// (services/plugin-http.cjs: routes, response and error shapes, 1 MiB default /
// 5 MiB max response, 20 redirects, Authorization dropped cross-origin, 60
// req/min per scraper, 10 in flight + queue, per-host circuit breaker) with the
// hardening the TV lacks: every hop goes through lib/egress, so private and
// loopback targets are rejected server-side, and no server cookies are ever
// attached. No plugin code runs here.
import type { FastifyInstance, FastifyReply } from "fastify";
import type { Headers, Response } from "undici";
import { EgressError, parseHttpUrl, safeFetch } from "../lib/egress.js";

export const PLUGIN_PROTOCOL_VERSION = 1;
const SERVICE_NAME = "nuvio-plugin-network";
const RUNTIME_VERSION = "nuvio-web-plugin-network/1";
const QUICKJS_VERSION = "quickjs-emscripten/0.32.0 (app-worker)";
const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_SERVICE_REQUEST_BYTES = Math.ceil(MAX_REQUEST_BYTES / 3) * 4 + 64 * 1024;
const DEFAULT_RESPONSE_BYTES = 1024 * 1024;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 20;
const DEFAULT_TIMEOUT_MS = 60_000;
const MIN_TIMEOUT_MS = 1000;
const MAX_ACTIVE_REQUESTS = 10;
const MAX_QUEUED_REQUESTS = 128;
const MAX_REQUESTS_PER_SCRAPER_PER_MINUTE = 60;
const CIRCUIT_FAILURE_LIMIT = 3;
const CIRCUIT_OPEN_MS = 30_000;
const MAX_HEADER_VALUE_LENGTH = 8192;
const DEFAULT_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";
// Never forwarded from the plugin: the browser session cookie must not leak
// and Host/framing headers are derived from the target URL.
const DROPPED_REQUEST_HEADERS = new Set([
  "cookie",
  "cookie2",
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "accept-encoding",
  "upgrade",
  "te",
  "trailer",
  "proxy-authorization",
  "proxy-connection",
  "expect"
]);

class AdmissionError extends Error {
  constructor(
    message: string,
    public readonly status: number
  ) {
    super(message);
    this.name = "AdmissionError";
  }
}

export interface ValidatedPluginRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  bodyKind: "none" | "text" | "base64";
  body: Buffer;
  responseEncoding: "text" | "base64";
  requestId: string;
  executionId: string;
  profileId: string;
  repositoryId: string;
  scraperId: string;
  maxResponseBytes: number;
  timeoutMs: number;
}

type ValidationResult = { ok: true; value: ValidatedPluginRequest } | { ok: false; error: string };

const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function text(value: unknown, max: number): string {
  return String(value ?? "").slice(0, max);
}

export function normalizePluginRequestHeaders(headers: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (headers && typeof headers === "object") {
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      const name = String(key || "").trim();
      if (!name || value == null) continue;
      if (DROPPED_REQUEST_HEADERS.has(name.toLowerCase())) continue;
      if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) continue;
      const stringValue = String(value);
      if (/[\r\n\0]/.test(stringValue)) continue;
      result[name] = stringValue;
    }
  }
  if (!Object.keys(result).some((key) => key.toLowerCase() === "user-agent")) {
    result["User-Agent"] = DEFAULT_USER_AGENT;
  }
  return result;
}

function hasHeader(headers: Record<string, string>, wanted: string): boolean {
  const lower = wanted.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

export function validatePluginFetchPayload(
  payload: Record<string, unknown>,
  now = Date.now()
): ValidationResult {
  let url: string;
  try {
    url = parseHttpUrl(String(payload.url || "")).toString();
  } catch (_) {
    return { ok: false, error: "Only valid HTTP(S) URLs are allowed" };
  }
  const requestedMethod = String(payload.method || "GET").toUpperCase();
  const method = ["POST", "PUT", "PATCH", "DELETE"].includes(requestedMethod)
    ? requestedMethod
    : "GET";
  const bodyText = typeof payload.body === "string" ? payload.body : "";
  const hasBinaryBody =
    Object.prototype.hasOwnProperty.call(payload, "bodyBase64") && payload.bodyBase64 !== undefined;
  const encodedBody = hasBinaryBody ? payload.bodyBase64 : "";
  if (hasBinaryBody && (typeof encodedBody !== "string" || !BASE64_PATTERN.test(encodedBody))) {
    return { ok: false, error: "Invalid binary request body" };
  }
  const requestedKind = payload.bodyKind;
  const bodyKind: string =
    requestedKind === undefined || requestedKind === null
      ? hasBinaryBody
        ? "base64"
        : method === "DELETE" || !bodyText
          ? "none"
          : "text"
      : String(requestedKind).toLowerCase();
  if (!["none", "text", "base64"].includes(bodyKind)) {
    return { ok: false, error: "Unsupported request body type" };
  }
  if ((bodyKind === "base64") !== hasBinaryBody) {
    return { ok: false, error: "Invalid binary request body" };
  }
  const body =
    bodyKind === "base64"
      ? Buffer.from(String(encodedBody), "base64")
      : bodyKind === "text"
        ? Buffer.from(bodyText, "utf8")
        : Buffer.alloc(0);
  if (body.length > MAX_REQUEST_BYTES) {
    return { ok: false, error: "Request body exceeds the plugin quota" };
  }
  const headers = normalizePluginRequestHeaders(payload.headers);
  // Same defaults OkHttp applies on Android when a plugin omits Content-Type.
  if (!hasHeader(headers, "Content-Type")) {
    if (method === "POST") headers["Content-Type"] = "application/x-www-form-urlencoded";
    if (["PUT", "PATCH"].includes(method) || (method === "DELETE" && bodyKind !== "none")) {
      headers["Content-Type"] = "application/json";
    }
  }
  const requestedTimeout = Number(payload.timeoutMs) || DEFAULT_TIMEOUT_MS;
  let timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.min(DEFAULT_TIMEOUT_MS, requestedTimeout));
  const deadline = Number(payload.deadline) || 0;
  if (deadline > 0) {
    const remaining = deadline - now;
    if (remaining <= 0) return { ok: false, error: "Plugin request deadline already passed" };
    timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.min(timeoutMs, remaining));
  }
  return {
    ok: true,
    value: {
      url,
      method,
      headers,
      bodyKind: bodyKind as "none" | "text" | "base64",
      body,
      responseEncoding: payload.responseEncoding === "base64" ? "base64" : "text",
      requestId: text(payload.requestId, 128),
      executionId: text(payload.executionId, 128),
      profileId: text(payload.profileId, 64),
      repositoryId: text(payload.repositoryId, 128),
      scraperId: text(payload.scraperId, 128),
      maxResponseBytes: Math.max(
        1,
        Math.min(
          MAX_RESPONSE_BYTES,
          Number(payload.maxResponseBytes || payload.maxBodyBytes) || DEFAULT_RESPONSE_BYTES
        )
      ),
      timeoutMs
    }
  };
}

function responseCharset(contentType: string | null): BufferEncoding {
  const match = String(contentType || "").match(/(?:^|;)\s*charset\s*=\s*["']?([^;"'\s]+)/i);
  if (!match) return "utf8";
  const charset = match[1].toLowerCase().replace(/[^a-z0-9-]/g, "");
  if (["utf8", "utf-8"].includes(charset)) return "utf8";
  if (
    [
      "iso88591",
      "iso-8859-1",
      "latin1",
      "latin-1",
      "windows1252",
      "windows-1252",
      "cp1252",
      "cp-1252"
    ].includes(charset)
  ) {
    return "latin1";
  }
  if (["utf16le", "utf-16le", "ucs2", "ucs-2"].includes(charset)) return "utf16le";
  return "utf8";
}

function lowercaseHeaders(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  const suffix = "\n...[truncated]";
  headers.forEach((value, key) => {
    const name = key.toLowerCase();
    let next = result[name] ? `${result[name]},${value}` : value;
    if (next.length > MAX_HEADER_VALUE_LENGTH) {
      next = next.slice(0, MAX_HEADER_VALUE_LENGTH - suffix.length) + suffix;
    }
    result[name] = next;
  });
  return result;
}

async function readCapped(
  response: Response,
  maxBytes: number
): Promise<{ bytes: Buffer; truncated: boolean }> {
  if (!response.body) return { bytes: Buffer.alloc(0), truncated: false };
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let length = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = Buffer.from(value);
    const remaining = maxBytes - length;
    if (chunk.length >= remaining) {
      chunks.push(chunk.subarray(0, remaining));
      length += remaining;
      truncated = true;
      await reader.cancel().catch(() => null);
      break;
    }
    chunks.push(chunk);
    length += chunk.length;
  }
  return { bytes: Buffer.concat(chunks), truncated };
}

interface InFlight {
  requestId: string;
  host: string;
  controller: AbortController;
  started: boolean;
  cancelled: boolean;
  finished: boolean;
  queued: { resolve: () => void; reject: (error: Error) => void } | null;
}

interface DiagnosticEntry {
  event: string;
  at: number;
  details: Record<string, unknown>;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch (_) {
    return "";
  }
}

function redactedUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`.slice(0, 768);
  } catch (_) {
    return "";
  }
}

function healthPayload() {
  const memory = process.memoryUsage();
  return {
    returnValue: true,
    service: SERVICE_NAME,
    protocolVersion: PLUGIN_PROTOCOL_VERSION,
    serviceVersion: 1,
    runtimeVersion: RUNTIME_VERSION,
    quickjsVersion: QUICKJS_VERSION,
    workerSupport: true,
    maxConcurrency: MAX_ACTIVE_REQUESTS,
    memoryTier: "bounded",
    defaultResponseBytes: DEFAULT_RESPONSE_BYTES,
    maxResponseBytes: MAX_RESPONSE_BYTES,
    memory: { rssBytes: memory.rss, heapUsedBytes: memory.heapUsed },
    jsPluginCapability: true,
    networkBoundary: true,
    transport: "nuvio-web"
  };
}

function send(reply: FastifyReply, status: number, body: Record<string, unknown>) {
  return reply.code(status).header("cache-control", "no-store").send(body);
}

export async function registerPlugin(app: FastifyInstance) {
  const inFlight = new Map<string, InFlight>();
  const queue: InFlight[] = [];
  let active = 0;
  const scraperWindows = new Map<string, number[]>();
  const hostCircuits = new Map<string, { failures: number; openUntil: number }>();
  const recentEvents: DiagnosticEntry[] = [];

  function record(event: string, details: Record<string, unknown> = {}) {
    recentEvents.push({ event: event.slice(0, 96), at: Date.now(), details });
    if (recentEvents.length > 32) recentEvents.shift();
  }

  function pump() {
    while (active < MAX_ACTIVE_REQUESTS && queue.length) {
      const state = queue.shift()!;
      if (state.cancelled || state.finished || !state.queued) continue;
      active += 1;
      state.started = true;
      const waiter = state.queued;
      state.queued = null;
      waiter.resolve();
    }
  }

  function release(state: InFlight) {
    if (state.started) active = Math.max(0, active - 1);
    state.finished = true;
    inFlight.delete(state.requestId);
    pump();
  }

  function admit(validated: ValidatedPluginRequest, requestId: string): InFlight {
    const now = Date.now();
    if (inFlight.has(requestId)) throw new AdmissionError("Duplicate plugin request id", 409);
    const shouldQueue = active >= MAX_ACTIVE_REQUESTS || queue.length > 0;
    if (shouldQueue && queue.length >= MAX_QUEUED_REQUESTS) {
      throw new AdmissionError("Plugin service concurrency quota exceeded", 429);
    }
    if (validated.scraperId) {
      const window = (scraperWindows.get(validated.scraperId) || []).filter(
        (at) => now - at < 60_000
      );
      if (window.length >= MAX_REQUESTS_PER_SCRAPER_PER_MINUTE) {
        scraperWindows.set(validated.scraperId, window);
        throw new AdmissionError("Plugin scraper request-rate quota exceeded", 429);
      }
      window.push(now);
      scraperWindows.set(validated.scraperId, window);
    }
    const host = hostOf(validated.url);
    const circuit = hostCircuits.get(host);
    if (circuit && circuit.openUntil <= now) hostCircuits.delete(host);
    else if (host && circuit && circuit.openUntil > now) {
      throw new AdmissionError("Plugin provider circuit is temporarily open", 503);
    }
    const state: InFlight = {
      requestId,
      host,
      controller: new AbortController(),
      started: false,
      cancelled: false,
      finished: false,
      queued: null
    };
    inFlight.set(requestId, state);
    return state;
  }

  function acquireSlot(state: InFlight): Promise<void> {
    if (active < MAX_ACTIVE_REQUESTS && queue.length === 0) {
      active += 1;
      state.started = true;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      state.queued = { resolve, reject };
      queue.push(state);
    });
  }

  function cancel(state: InFlight | undefined): boolean {
    if (!state || state.finished) return false;
    state.cancelled = true;
    if (state.queued) {
      const waiter = state.queued;
      state.queued = null;
      const index = queue.indexOf(state);
      if (index >= 0) queue.splice(index, 1);
      waiter.reject(new Error("Plugin request cancelled"));
      return true;
    }
    state.controller.abort(new Error("Plugin request cancelled"));
    return true;
  }

  function recordHostResult(host: string, failed: boolean) {
    if (!host) return;
    if (!failed) {
      hostCircuits.delete(host);
      return;
    }
    const circuit = hostCircuits.get(host) || { failures: 0, openUntil: 0 };
    circuit.failures += 1;
    if (circuit.failures >= CIRCUIT_FAILURE_LIMIT) circuit.openUntil = Date.now() + CIRCUIT_OPEN_MS;
    hostCircuits.set(host, circuit);
  }

  app.get("/plugin/health", async (_request, reply) => send(reply, 200, healthPayload()));

  app.get("/plugin/capabilities", async (_request, reply) => {
    const {
      service: _service,
      memory: _memory,
      transport: _transport,
      ...capabilities
    } = healthPayload();
    return send(reply, 200, capabilities);
  });

  app.get("/plugin/diagnostics", async (_request, reply) =>
    send(reply, 200, {
      returnValue: true,
      protocolVersion: PLUGIN_PROTOCOL_VERSION,
      activeRequests: active,
      queuedRequests: queue.length,
      memory: process.memoryUsage(),
      recentEvents: recentEvents.slice(-16)
    })
  );

  app.post("/plugin/cache/clear", async (_request, reply) =>
    send(reply, 200, { returnValue: true, cleared: true })
  );

  app.post("/plugin/cancel", async (request, reply) => {
    const body = (request.body || {}) as Record<string, unknown>;
    const requestId = String(body.requestId || "");
    const cancelled = cancel(inFlight.get(requestId));
    return send(reply, 200, { returnValue: true, requestId, cancelled });
  });

  app.post("/plugin/fetch", { bodyLimit: MAX_SERVICE_REQUEST_BYTES }, async (request, reply) => {
    const payload = (
      request.body && typeof request.body === "object" ? request.body : {}
    ) as Record<string, unknown>;
    const requestId =
      text(payload.requestId, 128) ||
      `service-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const validation = validatePluginFetchPayload(payload);
    if (!validation.ok) {
      record("fetch rejected", { requestId, error: validation.error });
      return send(reply, 400, { returnValue: false, errorText: validation.error, requestId });
    }
    const validated = validation.value;
    const details = {
      requestId,
      scraperId: validated.scraperId,
      method: validated.method,
      url: redactedUrl(validated.url)
    };
    record("fetch received", details);

    let state: InFlight;
    try {
      state = admit(validated, requestId);
    } catch (error) {
      const status = error instanceof AdmissionError ? error.status : 500;
      const errorText = error instanceof Error ? error.message : String(error);
      record("fetch admission rejected", { ...details, status, error: errorText });
      return send(reply, status, { returnValue: false, errorText, requestId });
    }

    // Node emits "close" on the request as soon as its body is consumed; only
    // the response side tells us the client really went away.
    const onClose = () => {
      if (!state.finished && !reply.raw.writableFinished) cancel(state);
    };
    reply.raw.on("close", onClose);

    try {
      await acquireSlot(state);
      const timeout = AbortSignal.timeout(validated.timeoutMs);
      const signal = AbortSignal.any([state.controller.signal, timeout]);
      const hasBody = validated.bodyKind !== "none" && validated.body.length > 0;
      const response = await safeFetch(
        validated.url,
        {
          method: validated.method,
          headers: validated.headers,
          body: hasBody ? validated.body : undefined,
          signal
        },
        {
          allowPrivate: app.config.ALLOW_PRIVATE_TARGETS,
          timeoutMs: validated.timeoutMs,
          maxRedirects: MAX_REDIRECTS
        }
      );
      const { bytes, truncated } = await readCapped(response, validated.maxResponseBytes);
      const headers = lowercaseHeaders(response.headers);
      const result = {
        requestId,
        returnValue: true,
        ok: response.status >= 200 && response.status < 300,
        status: response.status,
        statusText: response.statusText || "",
        url: response.url || validated.url,
        body: bytes.toString(responseCharset(response.headers.get("content-type"))),
        ...(validated.responseEncoding === "base64"
          ? { bodyBase64: bytes.toString("base64") }
          : {}),
        headers,
        truncated
      };
      recordHostResult(state.host, response.status >= 500);
      record("fetch response sent", {
        ...details,
        httpStatus: 200,
        providerStatus: response.status,
        truncated
      });
      return send(reply, 200, result);
    } catch (error) {
      const cancelled = state.cancelled;
      recordHostResult(state.host, !cancelled);
      let errorText = error instanceof Error ? error.message : String(error);
      let status = 502;
      if (cancelled) errorText = "Plugin request cancelled";
      else if (error instanceof EgressError) {
        status = error.status >= 400 && error.status < 500 ? error.status : 502;
      } else if (
        (error as Error)?.name === "TimeoutError" ||
        (error as Error)?.name === "AbortError"
      ) {
        errorText = "Plugin provider request timed out";
      }
      record("fetch response sent", { ...details, httpStatus: status, error: errorText });
      if (reply.raw.destroyed || reply.raw.writableEnded) return reply.hijack();
      return send(reply, status, { returnValue: false, errorText, requestId });
    } finally {
      reply.raw.off("close", onClose);
      release(state);
    }
  });
}
