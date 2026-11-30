// GET|HEAD|POST|PUT|PATCH|DELETE /proxy?url=<absolute http(s) url>
//
// Same-origin CORS proxy for Stremio add-on, TMDB, subtitle, image and
// integration (Trakt, SIMKL, MDBList, Debrid…) requests: TV WebViews are
// CORS-exempt, a browser is not. The session hook in auth.ts already gates
// it. Targets go through lib/egress (resolved address checked, connection
// pinned); only an allow-list of request headers is forwarded (never the
// session cookie; the API tokens the app itself attaches are passed on, as
// the TV companion proxies do), the upstream body is streamed through and
// cut off at PROXY_MAX_BYTES.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { Readable, Transform } from "node:stream";
import { EgressError, safeFetch } from "../lib/egress.js";

const FORWARDED_REQUEST_HEADERS = [
  "accept",
  "accept-language",
  "content-type",
  "range",
  "if-none-match",
  "if-modified-since",
  // Integration credentials the client attaches itself (never the cookie).
  "authorization",
  "apikey",
  "x-api-key",
  "trakt-api-key",
  "trakt-api-version",
  "simkl-api-key",
  "x-emby-authorization",
  "x-emby-token",
  "x-mediabrowser-token"
];
const BODY_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const FORWARDED_RESPONSE_HEADERS = [
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "etag",
  "last-modified"
];
const MAX_CACHE_SECONDS = 60 * 60;
const USER_AGENT = "NuvioWeb/1.0";
const RATE_LIMIT = { max: 600, timeWindow: "1 minute" };

export class ProxyBodyLimitError extends Error {
  constructor() {
    super("upstream body exceeds the proxy limit");
    this.name = "ProxyBodyLimitError";
  }
}

export function capCacheControl(
  value: string | null,
  maxSeconds = MAX_CACHE_SECONDS
): string | null {
  if (!value) return null;
  const directives = value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (directives.some((part) => /^(no-store|no-cache|private)$/i.test(part))) return value;
  return directives
    .map((part) => {
      const match = part.match(/^(s-)?max-age=(\d+)$/i);
      if (!match) return part;
      return `${match[1] || ""}max-age=${Math.min(Number(match[2]), maxSeconds)}`;
    })
    .join(", ");
}

// Streams the body through while counting bytes; destroys with
// ProxyBodyLimitError once the cap is exceeded so the client sees a broken
// transfer instead of a silently truncated file.
export function createByteLimitStream(maxBytes: number): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      seen += chunk.length;
      if (seen > maxBytes) {
        callback(new ProxyBodyLimitError());
        return;
      }
      callback(null, chunk);
    }
  });
}

function pickRequestHeaders(request: FastifyRequest): Record<string, string> {
  const out: Record<string, string> = { "user-agent": USER_AGENT };
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers[name];
    if (value == null) continue;
    out[name] = Array.isArray(value) ? value.join(", ") : String(value);
  }
  if (!BODY_METHODS.has(request.method)) delete out["content-type"];
  return out;
}

function sendError(reply: FastifyReply, status: number, message: string) {
  return reply.code(status).header("cache-control", "no-store").send({ error: message });
}

export async function registerProxy(app: FastifyInstance) {
  // Encapsulated so the raw-body parser only applies to the proxy route.
  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => {
      done(null, body);
    });

    scope.route({
      method: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
      url: "/proxy",
      config: { rateLimit: RATE_LIMIT },
      handler: async (request, reply) => {
        const config = scope.config;
        const query = request.query as Record<string, unknown>;
        const target = String(query.url || "");
        if (!target) return sendError(reply, 400, "missing url");

        const controller = new AbortController();
        const timeout = AbortSignal.timeout(config.PROXY_TIMEOUT_MS);
        const signal = AbortSignal.any([controller.signal, timeout]);
        let finished = false;
        const onClose = () => {
          if (!finished) controller.abort();
        };
        // Only the response side signals a real client disconnect ("close" on the
        // request fires as soon as its body is consumed).
        reply.raw.on("close", onClose);

        let upstream: Awaited<ReturnType<typeof safeFetch>>;
        try {
          const body =
            BODY_METHODS.has(request.method) && Buffer.isBuffer(request.body)
              ? request.body
              : undefined;
          upstream = await safeFetch(
            target,
            { method: request.method, headers: pickRequestHeaders(request), body, signal },
            {
              allowPrivate: config.ALLOW_PRIVATE_TARGETS,
              timeoutMs: config.PROXY_TIMEOUT_MS,
              maxRedirects: 5
            }
          );
        } catch (error) {
          finished = true;
          reply.raw.off("close", onClose);
          if (error instanceof EgressError) return sendError(reply, error.status, error.message);
          if (timeout.aborted) return sendError(reply, 504, "upstream request timed out");
          if (controller.signal.aborted && reply.raw.destroyed) return reply.hijack();
          if (controller.signal.aborted) return sendError(reply, 499, "client closed request");
          request.log.warn({ err: error, target }, "proxy upstream request failed");
          return sendError(reply, 502, "upstream request failed");
        }

        const declaredLength = Number(upstream.headers.get("content-length") || 0);
        if (declaredLength > config.PROXY_MAX_BYTES) {
          finished = true;
          await upstream.body?.cancel().catch(() => null);
          return sendError(reply, 502, "upstream body exceeds the proxy limit");
        }

        reply.code(upstream.status);
        for (const name of FORWARDED_RESPONSE_HEADERS) {
          const value = upstream.headers.get(name);
          if (value != null) reply.header(name, value);
        }
        const cacheControl = capCacheControl(upstream.headers.get("cache-control"));
        if (cacheControl) reply.header("cache-control", cacheControl);
        reply.header("x-content-type-options", "nosniff");

        if (
          request.method === "HEAD" ||
          !upstream.body ||
          upstream.status === 204 ||
          upstream.status === 304
        ) {
          finished = true;
          await upstream.body?.cancel().catch(() => null);
          return reply.send();
        }

        const limiter = createByteLimitStream(config.PROXY_MAX_BYTES);
        const source = Readable.fromWeb(upstream.body as never);
        source.on("error", (error) => limiter.destroy(error));
        limiter.on("error", (error) => {
          if (!source.destroyed) source.destroy(error);
          controller.abort();
          if (error instanceof ProxyBodyLimitError) {
            request.log.warn({ target }, "proxy body exceeded PROXY_MAX_BYTES; transfer aborted");
          }
        });
        limiter.on("close", () => {
          finished = true;
          reply.raw.off("close", onClose);
        });
        return reply.send(source.pipe(limiter));
      }
    });
  });
}
