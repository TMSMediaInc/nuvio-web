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
import { openSource, withUserAgent, type OpenedSource } from "../lib/relaySource.js";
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

const EMPTY_PROBE = {
  container: null,
  videoCodec: null,
  audioCodec: null,
  durationMs: null,
  audioTracks: [],
  subtitleTracks: []
};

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
  mode: ProbeDecision["mode"] | "playlist";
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
  /** What to tell the viewer if the browser cannot play it either. */
  problem?: string;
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

async function readBodyCapped(body: AsyncIterable<Uint8Array> | null, cap: number): Promise<Buffer | null> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body ?? []) {
    total += chunk.byteLength;
    if (total > cap) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function registerRelay(app: FastifyInstance) {
  const config = app.config;
  const egress = { allowPrivate: config.ALLOW_PRIVATE_TARGETS, timeoutMs: config.PROXY_TIMEOUT_MS };
  const slots = new ProcessSlots(config.RELAY_MAX_CONCURRENT);
  const probeCache = new ProbeCache();
  const keyframeCache = new Map<string, Promise<KeyframeIndex | null>>();
  const sources = new Map<string, { opened: Promise<OpenedSource>; expires: number }>();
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

  /** One lookup per source for ten minutes, shared by everything that reads it. */
  function lookUp(key: string, url: string, headers: Record<string, string>): Promise<OpenedSource> {
    const known = sources.get(key);
    if (known && known.expires > Date.now()) return known.opened;
    const opened = openSource(url, headers, egress);
    sources.set(key, { opened, expires: Date.now() + 10 * 60_000 });
    opened.then((source) => source.problem && sources.get(key)?.opened === opened && sources.delete(key));
    if (sources.size > 200) sources.delete(sources.keys().next().value as string);
    return opened;
  }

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
    const headers = withUserAgent(opts.headers, request.headers["user-agent"]);
    const sourceKey = `${sourceUrl}\n${JSON.stringify(headers)}`;
    const source = await lookUp(sourceKey, sourceUrl, headers);
    reply.header("Cache-Control", "no-store");
    const relayUrl = `/relay/${opts.raw}${parsed.pathAndQuery}`;
    if (source.kind === "playlist" || source.problem) {
      return reply.send({
        ...EMPTY_PROBE,
        mode: source.problem ? "direct" : "playlist",
        url: relayUrl,
        ...(source.problem ? { probeFailed: true, problem: source.problem } : {})
      } satisfies ProbeResponse);
    }
    const quick = source.kind === "matroska" || source.kind === "mp4";
    const indexFor = (container: string | null): Promise<KeyframeIndex | null> => {
      // Copied video is cut on its own keyframes: read the container index once per source
      // (a few range requests) so the playlist matches the cuts.
      let pending = keyframeCache.get(sourceKey);
      if (!pending) {
        pending = readKeyframes(
          { url: source.url, container },
          { headers: source.headers, allowPrivate: egress.allowPrivate, timeoutMs: 20_000 }
        ).catch(() => null);
        keyframeCache.set(sourceKey, pending);
        pending.then((index) => index ?? keyframeCache.delete(sourceKey));
        if (keyframeCache.size > 200)
          keyframeCache.delete(keyframeCache.keys().next().value as string);
      }
      return pending;
    };
    // MKV nearly always ends up needing its index: read it while ffprobe looks at the tracks.
    if (source.kind === "matroska") void indexFor("matroska");
    const inspect = () => probeSource(source.url, source.headers, {
      ffprobePath: config.FFPROBE_PATH,
      timeoutMs: 20_000,
      cache: probeCache,
      caps,
      quick,
      onError: (error: FfprobeError) =>
        request.log.warn(
          { err: error.message, stderr: error.stderr },
          "relay probe failed"
        )
    });
    let decision = await inspect();
    if (decision.probeFailed && quick) {
      // It is a video, so the host is what said no. Some allow one connection at a time.
      await keyframeCache.get(sourceKey);
      await new Promise((resolve) => setTimeout(resolve, 500));
      decision = await inspect();
    }
    if (decision.probeFailed) sources.delete(sourceKey);
    // The player asks for this after the browser failed on a file that looked playable.
    else if (request.headers["x-nuvio-convert"]) decision = { ...decision, mode: "hls" };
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
    if (decision.probeFailed) {
      body.probeFailed = true;
      body.problem = "This source is not a video the server can read. Try another one.";
    }
    if (decision.mode === "hls") {
      let keyframes: KeyframeIndex | null = null;
      if (decision.video?.copyable && decision.durationMs) {
        keyframes = await indexFor(decision.container);
        if (!keyframes) {
          request.log.warn({ source: sourceUrl }, "relay: no keyframe index; cutting by time");
        }
      }
      const session = hls.create(source.url, source.headers, decision, keyframes, {
        quick,
        refresh: async () => {
          sources.delete(sourceKey);
          const again = await lookUp(sourceKey, sourceUrl, headers);
          return again.problem ? null : again;
        }
      });
      // "x-nuvio-start" is where playback will begin: seconds, or a share of the film like "40%".
      const wanted = String(request.headers["x-nuvio-start"] ?? "0");
      const start = Number.parseFloat(wanted) || 0;
      hls.prewarm(session, wanted.endsWith("%") ? ((decision.durationMs ?? 0) / 1000) * (start / 100) : start);
      body.url = `/relay/hls/${session.id}/index.m3u8`;
      body.sessionId = session.id;
      body.videoMode = session.plan.video ? (session.plan.video.copy ? "copy" : "encode") : null;
    } else {
      body.url = relayUrl;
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
    const upstreamHeaders = sanitizeRequestHeaders(
      clientHeaders,
      withUserAgent(opts.headers, request.headers["user-agent"])
    );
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

    let content = response.body as AsyncIterable<Uint8Array> | null;
    let playlist = looksLikePlaylist(contentType, finalUrl);
    if (request.method === "GET" && response.status === 200 && content && !playlist) {
      // Some hosts send playlists under any name and type: look at the first bytes.
      const chunks = content[Symbol.asyncIterator]();
      const first = await chunks.next().catch(() => ({ done: true, value: undefined }) as const);
      playlist = !first.done && Buffer.from(first.value.subarray(0, 16)).toString("utf8").includes("#EXTM3U");
      content = (async function* () {
        if (first.done) return;
        yield first.value;
        for (let next = await chunks.next(); !next.done; next = await chunks.next()) yield next.value;
      })();
    }
    if (request.method === "GET" && response.status === 200 && playlist) {
      const buffer = await readBodyCapped(content, PLAYLIST_MAX_BYTES).catch(() => null);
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

    if (request.method === "HEAD" || !content) {
      await response.body?.cancel().catch(() => null);
      return reply.send();
    }

    const source = Readable.from(content as AsyncIterable<Uint8Array>);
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
