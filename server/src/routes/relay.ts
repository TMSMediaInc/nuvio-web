// Stream relay (PLAN.md §5.4). Same URL grammar as the TV companion proxies:
//
//   GET  /relay/probe/<opts>/<path>?<query>   → playability decision (JSON)
//   GET  /relay/<opts>/<path>?<query>         → passthrough (Range + header injection,
//                                               m3u8 rewriting) or fMP4 remux
//   GET  /relay/hls/<sessionId>/index.m3u8    → transcoded HLS playlist
//   GET  /relay/hls/<sessionId>/<segment>.ts  → transcoded segment
//   GET  /relay/nuvioReport=1&nuvioTrace=<id>/ → redirect report for a traced request
//
// The session cookie is enforced by the global onRequest hook. Sources are
// validated through lib/egress (http(s) only, no private targets unless
// ALLOW_PRIVATE_TARGETS); client cookies never go upstream.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable, Transform, pipeline } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Response as UndiciResponse } from "undici";
import { EgressError, resolveTarget, safeFetch, sanitizeRequestHeaders } from "../lib/egress.js";
import {
  RelayOptsError,
  looksLikePlaylist,
  parseRelayRequest,
  rewritePlaylist,
  withRelayMode,
  type RelayOpts
} from "../lib/relayOpts.js";
import {
  FfprobeError,
  ProbeCache,
  probeCacheKey,
  probeSource,
  type ProbeDecision
} from "../lib/relayProbe.js";
import {
  HlsSessionManager,
  ProcessSlots,
  RelayBusyError,
  TraceReports,
  isSessionId,
  isServableFile,
  remuxArgs,
  spawnFfmpeg
} from "../lib/relaySessions.js";

const PLAYLIST_MAX_BYTES = 8 * 1024 * 1024;
const PASSTHROUGH_RESPONSE_HEADERS = [
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "etag",
  "last-modified",
  "cache-control"
];
const PLAYLIST_TYPE = "application/vnd.apple.mpegurl";

export interface ProbeResponse {
  mode: ProbeDecision["mode"];
  /** Path the player should load (same origin): /relay/<opts>/<path> or /relay/hls/<id>/index.m3u8. */
  url: string;
  container: string | null;
  videoCodec: string | null;
  audioCodec: string | null;
  durationMs: number | null;
  /** Only for mode "hls". */
  sessionId?: string;
  /** True when ffprobe failed and "direct" is a guess. */
  probeFailed?: boolean;
}

function rawUrl(request: FastifyRequest): string {
  return String(request.raw.url || request.url || "");
}

function sendError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof RelayOptsError || error instanceof EgressError) {
    return reply.code(error.status).send({ error: error.message });
  }
  if (error instanceof RelayBusyError) {
    return reply.code(503).header("Retry-After", "10").send({ error: "relay_busy" });
  }
  throw error;
}

function clientGone(reply: FastifyReply): boolean {
  return reply.raw.destroyed || reply.raw.writableEnded;
}

/**
 * Passes chunks through while resetting an idle timer on each one; on timeout
 * the stream is destroyed and `onTimeout` runs (which aborts the upstream).
 */
function idleGuard(ms: number, onTimeout: () => void): Transform {
  let timer: NodeJS.Timeout | null = null;
  const guard = new Transform({
    transform(chunk, _encoding, callback) {
      arm();
      callback(null, chunk);
    },
    flush(callback) {
      disarm();
      callback();
    }
  });
  const fire = () => {
    disarm();
    onTimeout();
    guard.destroy(new Error("relay idle timeout"));
  };
  function arm() {
    disarm();
    timer = setTimeout(fire, ms);
    timer.unref();
  }
  function disarm() {
    if (timer) clearTimeout(timer);
    timer = null;
  }
  guard.once("close", disarm);
  arm();
  return guard;
}

async function readBodyCapped(body: UndiciResponse["body"], cap: number): Promise<Buffer | null> {
  if (!body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cap) {
        await reader.cancel().catch(() => null);
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

export async function registerRelay(app: FastifyInstance) {
  const config = app.config;
  const egress = { allowPrivate: config.ALLOW_PRIVATE_TARGETS, timeoutMs: config.PROXY_TIMEOUT_MS };
  const slots = new ProcessSlots(config.RELAY_MAX_CONCURRENT);
  const probeCache = new ProbeCache();
  const traces = new TraceReports();
  const hls = new HlsSessionManager({
    ffmpegPath: config.FFMPEG_PATH,
    cacheDir: path.join(config.DATA_PATH, "relay-cache"),
    slots,
    idleTimeoutMs: config.RELAY_IDLE_TIMEOUT_MS,
    maxDurationMs: config.RELAY_MAX_DURATION_MS,
    hwaccel: process.env.FFMPEG_HWACCEL,
    logger: app.log
  });
  await hls.start();
  app.addHook("onClose", async () => {
    await hls.stop();
  });

  // -------------------------------------------------------------------------
  // Probe

  app.get("/relay/probe/*", async (request, reply) => {
    let parsed;
    try {
      parsed = parseRelayRequest(rawUrl(request), "/relay/probe");
      if (parsed.opts.report) throw new RelayOptsError("not a media url");
      // Validates scheme/host/private ranges. ffprobe resolves the host again
      // itself, so a DNS rebind between the two lookups is a residual risk.
      await resolveTarget(parsed.sourceUrl, egress);
    } catch (error) {
      return sendError(reply, error);
    }
    const { opts, pathAndQuery, sourceUrl } = parsed;
    const decision = await probeSource(sourceUrl, opts.headers, {
      ffprobePath: config.FFPROBE_PATH,
      timeoutMs: 20_000,
      cache: probeCache,
      onError: (error: FfprobeError) =>
        request.log.warn(
          { err: error.message, stderr: error.stderr },
          "relay probe failed; falling back to direct"
        )
    });
    reply.header("Cache-Control", "no-store");
    const body: ProbeResponse = {
      mode: decision.mode,
      url: "",
      container: decision.container,
      videoCodec: decision.videoCodec,
      audioCodec: decision.audioCodec,
      durationMs: decision.durationMs
    };
    if (decision.probeFailed) body.probeFailed = true;
    if (decision.mode === "hls") {
      const session = hls.create(sourceUrl, opts.headers, decision.audioCodec);
      body.url = `/relay/hls/${session.id}/index.m3u8`;
      body.sessionId = session.id;
    } else {
      const rawOpts = withRelayMode(opts.raw, decision.mode === "remux" ? "remux" : null);
      body.url = `/relay/${rawOpts}${pathAndQuery}`;
    }
    return reply.send(body);
  });

  // -------------------------------------------------------------------------
  // HLS sessions

  app.get<{ Params: { sessionId: string; file: string } }>(
    "/relay/hls/:sessionId/:file",
    async (request, reply) => {
      const { sessionId, file } = request.params;
      if (!isSessionId(sessionId) || !isServableFile(file)) {
        return reply.code(404).send({ error: "not_found" });
      }
      const session = hls.get(sessionId);
      if (!session) return reply.code(404).send({ error: "unknown_session" });
      hls.touch(session);
      const filePath = hls.filePath(session, file);
      if (!filePath) return reply.code(404).send({ error: "not_found" });

      if (file === "index.m3u8") {
        try {
          await hls.ensureStarted(session);
        } catch (error) {
          if (error instanceof RelayBusyError) return sendError(reply, error);
          request.log.error({ err: error, sessionId }, "relay hls session could not start");
          return reply.code(500).send({ error: "transcode_failed" });
        }
        const ready = await hls.waitForPlaylist(session, 15_000);
        if (!ready) {
          if (session.state === "failed") {
            return reply.code(502).send({ error: "transcode_failed" });
          }
          return reply.code(503).header("Retry-After", "5").send({ error: "transcode_not_ready" });
        }
        let playlist: string;
        try {
          playlist = await fsp.readFile(filePath, "utf8");
        } catch (_) {
          return reply.code(502).send({ error: "transcode_failed" });
        }
        return reply.header("Cache-Control", "no-store").type(PLAYLIST_TYPE).send(playlist);
      }

      let stat: fs.Stats;
      try {
        stat = await fsp.stat(filePath);
      } catch (_) {
        return reply.code(404).send({ error: "segment_not_found" });
      }
      reply.header("Cache-Control", "no-store");
      reply.header("Content-Length", String(stat.size));
      reply.type("video/mp2t");
      return reply.send(fs.createReadStream(filePath));
    }
  );

  // -------------------------------------------------------------------------
  // Passthrough / remux / redirect report

  app.route({
    method: ["GET", "HEAD"],
    url: "/relay/*",
    handler: async (request, reply) => {
      let parsed;
      try {
        parsed = parseRelayRequest(rawUrl(request));
      } catch (error) {
        return sendError(reply, error);
      }
      const { opts, sourceUrl } = parsed;

      if (opts.report) {
        reply.header("Cache-Control", "no-store");
        if (request.method !== "GET" || !opts.traceId) {
          return reply.code(request.method === "GET" ? 400 : 405).send({ status: "invalid" });
        }
        return reply.send(traces.report(opts.traceId));
      }

      try {
        await resolveTarget(sourceUrl, egress);
      } catch (error) {
        return sendError(reply, error);
      }

      const wantsRemux =
        opts.mode === "remux" ||
        probeCache.get(probeCacheKey(sourceUrl, opts.headers))?.mode === "remux";
      if (wantsRemux) return remux(request, reply, sourceUrl, opts);
      return passthrough(request, reply, sourceUrl, opts);
    }
  });

  async function passthrough(
    request: FastifyRequest,
    reply: FastifyReply,
    sourceUrl: string,
    opts: RelayOpts
  ) {
    const abort = new AbortController();
    reply.raw.once("close", () => {
      if (!reply.raw.writableFinished) abort.abort();
    });

    const clientHeaders: Record<string, string | string[] | undefined> = {};
    if (request.headers.range) clientHeaders.range = request.headers.range;
    if (request.headers["if-range"]) clientHeaders["if-range"] = request.headers["if-range"];
    const upstreamHeaders = sanitizeRequestHeaders(clientHeaders, opts.headers);
    // Keep bodies byte-identical to what the origin stores so content-length
    // and ranges stay meaningful.
    upstreamHeaders["accept-encoding"] = "identity";

    const sequence = traces.begin(opts.traceId, sourceUrl);
    let method = request.method === "HEAD" ? "HEAD" : "GET";
    let response;
    try {
      response = await safeFetch(
        sourceUrl,
        { method, headers: upstreamHeaders, signal: abort.signal },
        egress
      );
      if (method === "HEAD" && (response.status === 405 || response.status === 501)) {
        method = "GET";
        response = await safeFetch(
          sourceUrl,
          { method, headers: upstreamHeaders, signal: abort.signal },
          egress
        );
      }
    } catch (error) {
      if (abort.signal.aborted || clientGone(reply)) return reply.hijack();
      if (error instanceof EgressError) return sendError(reply, error);
      request.log.warn(
        { err: (error as Error)?.message, source: sourceUrl },
        "relay upstream fetch failed"
      );
      return reply.code(502).send({ error: "upstream_failed" });
    }

    const finalUrl = response.url || sourceUrl;
    traces.complete(opts.traceId, sequence, finalUrl, response.status);

    const contentType = response.headers.get("content-type");
    const encoded = Boolean(response.headers.get("content-encoding"));

    if (
      request.method === "GET" &&
      response.status === 200 &&
      looksLikePlaylist(contentType, finalUrl)
    ) {
      const buffer = await readBodyCapped(response.body, PLAYLIST_MAX_BYTES).catch(() => null);
      if (!buffer) return reply.code(502).send({ error: "playlist_too_large" });
      const rewritten = rewritePlaylist(buffer.toString("utf8"), finalUrl, opts);
      reply.code(200);
      reply.header("Cache-Control", "no-store");
      reply.type(PLAYLIST_TYPE);
      return reply.send(rewritten);
    }

    reply.code(response.status);
    for (const name of PASSTHROUGH_RESPONSE_HEADERS) {
      const value = response.headers.get(name);
      if (value == null) continue;
      if (name === "content-length" && encoded) continue;
      reply.header(name, value);
    }
    if (!contentType) reply.type("application/octet-stream");

    if (request.method === "HEAD" || !response.body) {
      await response.body?.cancel().catch(() => null);
      return reply.send();
    }

    const source = Readable.fromWeb(
      response.body as import("node:stream/web").ReadableStream<Uint8Array>
    );
    const guard = idleGuard(config.RELAY_IDLE_TIMEOUT_MS, () => abort.abort());
    pipeline(source, guard, (error) => {
      if (error && !abort.signal.aborted && !clientGone(reply)) {
        request.log.warn(
          { err: error.message, source: sourceUrl },
          "relay passthrough stream ended with error"
        );
      }
    });
    return reply.send(guard);
  }

  async function remux(
    request: FastifyRequest,
    reply: FastifyReply,
    sourceUrl: string,
    opts: RelayOpts
  ) {
    reply.header("Cache-Control", "no-store");
    reply.header("Accept-Ranges", "none");
    reply.type("video/mp4");
    if (request.method === "HEAD") return reply.code(200).send();

    let release: () => void;
    try {
      release = slots.acquire();
    } catch (error) {
      return sendError(reply, error);
    }
    const proc = spawnFfmpeg(
      config.FFMPEG_PATH,
      remuxArgs({ url: sourceUrl, headers: opts.headers }),
      "pipe"
    );
    let clientClosed = false;
    const stop = () => {
      clientClosed = true;
      proc.kill();
    };
    reply.raw.once("close", () => {
      if (!reply.raw.writableFinished) stop();
    });
    proc.exit.then((code) => {
      release();
      if (code !== 0 && !clientClosed) {
        request.log.error(
          { code, source: sourceUrl, stderr: proc.stderrTail() },
          "relay remux failed"
        );
      }
    });

    const stdout = proc.child.stdout as Readable;
    const guard = idleGuard(config.RELAY_IDLE_TIMEOUT_MS, stop);
    pipeline(stdout, guard, (error) => {
      if (error && !clientClosed) {
        request.log.warn(
          { err: error.message, source: sourceUrl },
          "relay remux stream ended with error"
        );
      }
    });
    reply.code(200);
    return reply.send(guard);
  }
}
