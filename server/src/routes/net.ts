// ANY /net?url=<absolute http(s) url>
//
// The app's network access. A browser page may only read other sites that opt in and may not set
// headers such as User-Agent or Referer; the desktop app has neither limit. The page therefore sends
// its headers as JSON in x-nuvio-headers and gets the site's headers back the same way. Every hop is
// checked by lib/egress, and this server's own cookie is never passed on.
import type { FastifyInstance, FastifyReply } from "fastify";
import { Readable, Transform } from "node:stream";
import { EgressError, safeFetch } from "../lib/egress.js";

const BLOCKED_REQUEST_HEADERS = new Set([
  "host", "connection", "content-length", "transfer-encoding", "keep-alive", "upgrade", "te", "trailer",
  "proxy-authorization", "proxy-connection", "expect", "accept-encoding"
]);
const HIDDEN_RESPONSE_HEADERS = new Set([
  "connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length", "content-security-policy"
]);
const DEFAULT_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

export function decodeHeaders(raw: unknown): Record<string, string> {
  const headers: Record<string, string> = { "user-agent": DEFAULT_USER_AGENT };
  if (!raw) return headers;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeURIComponent(String(raw)));
  } catch (_) {
    throw new EgressError("invalid x-nuvio-headers");
  }
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    const key = name.toLowerCase();
    const text = String(value ?? "");
    if (!HEADER_NAME.test(key) || BLOCKED_REQUEST_HEADERS.has(key) || /[\r\n\0]/.test(text)) continue;
    headers[key] = text;
  }
  return headers;
}

export function limitBytes(maxBytes: number): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      seen += chunk.length;
      if (seen > maxBytes) callback(new Error("response exceeds the proxy limit"));
      else callback(null, chunk);
    }
  });
}

type Upstream = Awaited<ReturnType<typeof safeFetch>>;

/** Passes an upstream answer on, with its headers readable by the page. */
export function describeUpstream(reply: FastifyReply, upstream: Upstream, url: string) {
  const headers: Record<string, string> = {};
  upstream.headers.forEach((value, name) => {
    if (!HIDDEN_RESPONSE_HEADERS.has(name)) headers[name] = headers[name] ? `${headers[name]}, ${value}` : value;
  });
  let encoded = encodeURIComponent(JSON.stringify(headers));
  if (encoded.length > 12_000) {
    // Node refuses very large header blocks; cookies are the only headers that grow this far.
    delete headers["set-cookie"];
    encoded = encodeURIComponent(JSON.stringify(headers));
  }
  reply.code(upstream.status);
  reply.header("x-nuvio-response-headers", encoded);
  reply.header("x-nuvio-final-url", encodeURI(decodeURISafe(upstream.url || url)));
  reply.header("content-type", upstream.headers.get("content-type") || "application/octet-stream");
}

function decodeURISafe(value: string): string {
  try {
    return decodeURI(value);
  } catch (_) {
    return value;
  }
}

export async function registerNet(app: FastifyInstance) {
  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => done(null, body));

    scope.route({
      method: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
      url: "/net",
      handler: async (request, reply) => {
        const { config } = scope;
        // Only this app's own pages may use the proxy, never a link or form on another site.
        if (request.headers["x-nuvio-net"] !== "1") return reply.code(403).send({ error: "forbidden" });
        const target = String((request.query as Record<string, unknown>).url || "");
        const abort = new AbortController();
        reply.raw.once("close", () => {
          if (!reply.raw.writableFinished) abort.abort();
        });
        let upstream: Upstream;
        try {
          upstream = await safeFetch(
            target,
            {
              method: request.method,
              headers: decodeHeaders(request.headers["x-nuvio-headers"]),
              body: Buffer.isBuffer(request.body) && request.body.length ? request.body : undefined,
              signal: AbortSignal.any([abort.signal, AbortSignal.timeout(config.PROXY_TIMEOUT_MS)])
            },
            {
              allowPrivate: config.ALLOW_PRIVATE_TARGETS,
              timeoutMs: config.PROXY_TIMEOUT_MS,
              maxRedirects: 10,
              followRedirects: request.headers["x-nuvio-no-redirect"] !== "1"
            }
          );
        } catch (error) {
          if (abort.signal.aborted) return reply.hijack();
          reply.header("x-nuvio-net-error", "1").header("cache-control", "no-store");
          if (error instanceof EgressError) return reply.code(error.status).send({ error: error.message });
          return reply.code(502).send({ error: "The site could not be reached" });
        }
        describeUpstream(reply, upstream, target);
        const maxAge = /max-age=(\d+)/.exec(upstream.headers.get("cache-control") || "")?.[1];
        reply.header("cache-control", maxAge && upstream.ok ? `private, max-age=${Math.min(Number(maxAge), 86_400)}` : "no-store");
        if (request.method === "HEAD" || !upstream.body || [204, 304].includes(upstream.status)) {
          await upstream.body?.cancel().catch(() => null);
          return reply.send();
        }
        const source = Readable.fromWeb(upstream.body as never);
        const limited = limitBytes(config.PROXY_MAX_BYTES);
        source.on("error", (error) => limited.destroy(error));
        limited.on("error", () => source.destroy());
        return reply.send(source.pipe(limited));
      }
    });
  });
}
