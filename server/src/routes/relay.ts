// Stream relay (PLAN.md §5.4). Same URL grammar as the TV companion proxies:
//
//   GET  /relay/probe/<opts>/<path>?<query>   → playability decision (JSON)
//   GET  /relay/<opts>/<path>?<query>         → passthrough (Range + header injection,
//                                               m3u8 rewriting)
//   GET  /relay/hls/<sessionId>/index.m3u8    → HLS session master playlist
//   GET  /relay/hls/<sessionId>/<file>        → media playlists, segments, subtitles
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
  type RelayOpts
} from "../lib/relayOpts.js";
import {
  FfprobeError,
  ProbeCache,
  parseClientCaps,
  probeSource,
  type ProbeDecision
} from "../lib/relayProbe.js";
import {
  HlsSessionManager,
  ProcessSlots,
  RelayBusyError,
  TraceReports,
  isServableFile,
  isSessionId
} from "../lib/relaySessions.js";
import { readKeyframes, type KeyframeIndex } from "../lib/relayKeyframes.js";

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

export interface ProbeTrack {
  index: number;
  codec: string;
  language: string | null;
  title: string | null;
  channels?: number | null;
  isDefault: boolean;
  forced?: boolean;
}

export interface ProbeResponse {
  mode: ProbeDecision["mode"];
  /** Path the player should load (same origin): /relay/<opts>/<path> or /relay/hls/<id>/index.m3u8. */
  url: string;
  container: string | null;
  videoCodec: string | null;
  audioCodec: string | null;
  durationMs: number | null;
  /** How the HLS session delivers the video: copied as-is or re-encoded. */
  videoMode?: "copy" | "encode" | null;
  audioTracks: ProbeTrack[];
  subtitleTracks: ProbeTrack[];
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
  const keyframeCache = new Map<string, Promise<KeyframeIndex | null>>();
  const traces = new TraceReports();
  const hls = new HlsSessionManager({
    ffmpegPath: config.FFMPEG_PATH,
    cacheDir: path.join(config.DATA_PATH, "relay-cache"),
    slots,
    idleTimeoutMs: config.RELAY_SESSION_IDLE_MS,
    maxDurationMs: config.RELAY_MAX_DURATION_MS,
    segmentSeconds: config.RELAY_SEGMENT_SECONDS,
    maxHeight: config.RELAY_MAX_HEIGHT,
    hwaccel: config.FFMPEG_HWACCEL,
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
    const { opts, sourceUrl } = parsed;
    const caps = parseClientCaps(new URLSearchParams(opts.raw).get("nuvioCaps"));
    const decision = await probeSource(sourceUrl, opts.headers, {
      ffprobePath: config.FFPROBE_PATH,
      timeoutMs: 20_000,
      cache: probeCache,
      caps,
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
      durationMs: decision.durationMs,
      videoMode: null,
      audioTracks: decision.audioTracks.map((track) => ({
        index: track.index,
        codec: track.codec,
        language: track.language,
        title: track.title,
        channels: track.channels,
        isDefault: track.isDefault
      })),
      subtitleTracks: decision.subtitleTracks
        .filter((track) => track.text)
        .map((track) => ({
          index: track.index,
          codec: track.codec,
          language: track.language,
          title: track.title,
          isDefault: track.isDefault,
          forced: track.forced
        }))
    };
    if (decision.probeFailed) body.probeFailed = true;
    if (decision.mode === "hls") {
      let keyframes: KeyframeIndex | null = null;
      if (decision.video?.copyable && decision.durationMs) {
        // Copied video is cut on its own keyframes: read the container index
        // once per URL (a few range requests) so the playlist matches the cuts.
        const cacheKey = `${sourceUrl}\n${JSON.stringify(opts.headers)}`;
        let pending = keyframeCache.get(cacheKey);
        if (!pending) {
          pending = readKeyframes(
            { url: sourceUrl, container: decision.container },
            { headers: opts.headers, allowPrivate: egress.allowPrivate, timeoutMs: 20_000 }
          ).catch(() => null);
          keyframeCache.set(cacheKey, pending);
          if (keyframeCache.size > 200)
            keyframeCache.delete(keyframeCache.keys().next().value as string);
        }
        keyframes = await pending;
        if (!keyframes) {
          request.log.warn({ source: sourceUrl }, "relay: no keyframe index; cutting by time");
        }
      }
      const session = hls.create(sourceUrl, opts.headers, decision, keyframes);
      body.url = `/relay/hls/${session.id}/index.m3u8`;
      body.sessionId = session.id;
      body.videoMode = session.plan.video ? (session.plan.video.copy ? "copy" : "encode") : null;
    } else {
      body.url = `/relay/${opts.raw}${parsed.pathAndQuery}`;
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
      reply.header("Cache-Control", "no-store");

      let result;
      try {
        result = file.endsWith(".m3u8")
          ? await hls.playlist(session, file)
          : await hls.segment(session, file);
      } catch (error) {
        request.log.error({ err: error, sessionId, file }, "relay hls request failed");
        return reply.code(500).send({ error: "transcode_failed" });
      }
      switch (result.status) {
        case "body":
          return reply.type(result.contentType).send(result.body);
        case "file": {
          let stat: fs.Stats;
          try {
            stat = await fsp.stat(result.path);
          } catch (_) {
            return reply.code(404).send({ error: "segment_not_found" });
          }
          reply.header("Content-Length", String(stat.size));
          reply.type(result.contentType);
          return reply.send(fs.createReadStream(result.path));
        }
        case "busy":
          return reply.code(503).header("Retry-After", "10").send({ error: "relay_busy" });
        case "not_ready":
          return reply.code(503).header("Retry-After", "3").send({ error: "transcode_not_ready" });
        case "failed":
          return reply.code(502).send({ error: "transcode_failed" });
        default:
          return reply.code(404).send({ error: "not_found" });
      }
    }
  );

  // The player says when it is done, so the conversion stops at once instead of timing out.
  app.delete<{ Params: { sessionId: string } }>("/relay/hls/:sessionId", async (request, reply) => {
    await hls.destroy(request.params.sessionId);
    return reply.code(204).send();
  });

  // -------------------------------------------------------------------------
  // Passthrough / redirect report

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
}
