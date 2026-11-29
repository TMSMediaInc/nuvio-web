// GET /tracks/<encodeURIComponent(media url)> → embedded audio/subtitle track
// listing, the browser branch of js/data/repository/localMediaTracksRepository
// (same URL grammar and array shape as the TV companion's EngineFS /tracks/:
// `[{id, type: "audio"|"text"|"video", lang, label, codec}]`, `[]` on failure).
//
// GET /subtitles.vtt?from=<url> → external subtitle fetched server-side,
// decoded (utf-8, windows-1252 fallback) and converted to WebVTT, as the TV
// companion's /subtitles.vtt. Registered here because app.ts wires one
// register function for the media helpers.
import { execFile } from "node:child_process";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { EgressError, resolveTarget, safeFetch } from "../lib/egress.js";
import { decodeSubtitleBytes, toWebVtt } from "../lib/subtitles.js";

const FFPROBE_TIMEOUT_MS = 20_000;
const FFPROBE_MAX_OUTPUT = 4 * 1024 * 1024;
const TRACKS_CACHE_TTL_MS = 60 * 60 * 1000;
const TRACKS_CACHE_MAX_ENTRIES = 512;
const SUBTITLE_MAX_BYTES = 2 * 1024 * 1024;
const SUBTITLE_TIMEOUT_MS = 15_000;
const RATE_LIMIT = { max: 120, timeWindow: "1 minute" };

export interface TrackInfo {
  id: number;
  type: "audio" | "text" | "video";
  lang: string | null;
  label: string | null;
  codec: string | null;
  codec_name: string | null;
  default: boolean;
  forced: boolean;
  channels?: number;
}

interface FfprobeStream {
  index?: number;
  codec_type?: string;
  codec_name?: string;
  channels?: number;
  tags?: Record<string, string>;
  disposition?: Record<string, number>;
}

// ffprobe codec names → the Matroska-style ids the player already recognises
// from the TV companion (S_TEXT/UTF8 without the S_/A_ prefix, as EngineFS).
const CODEC_IDS: Record<string, string> = {
  subrip: "TEXT/UTF8",
  srt: "TEXT/UTF8",
  text: "TEXT/UTF8",
  ass: "TEXT/ASS",
  ssa: "TEXT/SSA",
  webvtt: "TEXT/WEBVTT",
  mov_text: "TX3G",
  hdmv_pgs_subtitle: "HDMV/PGS",
  dvd_subtitle: "VOBSUB",
  dvb_subtitle: "DVBSUB",
  aac: "AAC",
  ac3: "AC3",
  eac3: "EAC3",
  dts: "DTS",
  truehd: "TRUEHD",
  mlp: "MLP",
  mp3: "MPEG/L3",
  mp2: "MPEG/L2",
  opus: "OPUS",
  vorbis: "VORBIS",
  flac: "FLAC",
  alac: "ALAC",
  h264: "MPEG4/ISO/AVC",
  hevc: "MPEGH/ISO/HEVC",
  vp9: "VP9",
  av1: "AV1",
  mpeg4: "MPEG4/ISO/ASP",
  mpeg2video: "MPEG2"
};

function codecId(name: string | undefined): string | null {
  const key = String(name || "").toLowerCase();
  if (!key) return null;
  if (CODEC_IDS[key]) return CODEC_IDS[key];
  if (key.startsWith("pcm_")) return "PCM/INT/LIT";
  return key.toUpperCase();
}

function trackLanguage(tags: Record<string, string> = {}): string | null {
  const value = String(tags.language || tags.LANGUAGE || "")
    .trim()
    .toLowerCase();
  return value && !["und", "unknown", "zxx"].includes(value) ? value : null;
}

export function mapFfprobeStreams(streams: FfprobeStream[]): TrackInfo[] {
  const out: TrackInfo[] = [];
  for (const stream of streams || []) {
    const kind = String(stream.codec_type || "").toLowerCase();
    const type =
      kind === "audio" ? "audio" : kind === "subtitle" ? "text" : kind === "video" ? "video" : null;
    if (!type) continue;
    const tags = stream.tags || {};
    const disposition = stream.disposition || {};
    const label = String(tags.title || tags.TITLE || tags.handler_name || "").trim() || null;
    out.push({
      id: Number(stream.index ?? out.length),
      type,
      lang: trackLanguage(tags),
      label,
      codec: codecId(stream.codec_name),
      codec_name: stream.codec_name || null,
      default: Number(disposition.default || 0) === 1,
      forced: Number(disposition.forced || 0) === 1,
      ...(type === "audio" && stream.channels ? { channels: Number(stream.channels) } : {})
    });
  }
  return out;
}

function runFfprobe(binary: string, url: string): Promise<FfprobeStream[]> {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      [
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_streams",
        "-show_format",
        "-user_agent",
        "NuvioWeb/1.0",
        url
      ],
      {
        timeout: FFPROBE_TIMEOUT_MS,
        maxBuffer: FFPROBE_MAX_OUTPUT,
        killSignal: "SIGKILL",
        windowsHide: true
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        try {
          const parsed = JSON.parse(String(stdout || "{}")) as { streams?: FfprobeStream[] };
          resolve(Array.isArray(parsed.streams) ? parsed.streams : []);
        } catch (parseError) {
          reject(parseError);
        }
      }
    );
  });
}

// `/tracks/<encoded url>`: the whole remainder of the path is one encoded
// component, so read it from the raw URL instead of trusting router param
// decoding (which would otherwise split on a decoded "/" or "?").
export function extractTracksTarget(rawUrl: string): string {
  const path = String(rawUrl || "").replace(/^\/tracks\/?/, "");
  if (!path) return "";
  try {
    return decodeURIComponent(path);
  } catch (_) {
    return "";
  }
}

export async function registerTracks(app: FastifyInstance) {
  const cache = new Map<string, { expiresAt: number; tracks: TrackInfo[] }>();
  const pending = new Map<string, Promise<TrackInfo[]>>();

  function remember(url: string, tracks: TrackInfo[], ttl = TRACKS_CACHE_TTL_MS) {
    if (cache.size >= TRACKS_CACHE_MAX_ENTRIES) {
      const [oldest] = cache.keys();
      cache.delete(oldest);
    }
    cache.set(url, { tracks, expiresAt: Date.now() + ttl });
  }

  async function probe(url: string, log: FastifyInstance["log"]): Promise<TrackInfo[]> {
    const cached = cache.get(url);
    if (cached && cached.expiresAt > Date.now()) return cached.tracks;
    const inflight = pending.get(url);
    if (inflight) return inflight;
    const task = (async () => {
      // Validate the resolved address before ffprobe opens the URL itself.
      // ffprobe then performs its own DNS lookup, so a host whose record
      // changes between this check and its connect (DNS rebind) could still
      // point it at a private address; the window is small and the only
      // readable output is stream metadata, not response bodies.
      await resolveTarget(url, { allowPrivate: app.config.ALLOW_PRIVATE_TARGETS });
      try {
        const tracks = mapFfprobeStreams(await runFfprobe(app.config.FFPROBE_PATH, url));
        remember(url, tracks, tracks.length ? TRACKS_CACHE_TTL_MS : 60_000);
        return tracks;
      } catch (error) {
        log.warn({ err: error, target: url }, "ffprobe track listing failed");
        remember(url, [], 60_000);
        return [];
      }
    })();
    pending.set(url, task);
    try {
      return await task;
    } finally {
      pending.delete(url);
    }
  }

  const handleTracks = async (request: FastifyRequest, reply: FastifyReply) => {
    const target = extractTracksTarget(String(request.raw.url || "").split("?")[0]);
    if (!target) return reply.code(400).send({ error: "missing media url" });
    try {
      const tracks = await probe(target, request.log);
      reply.header("cache-control", "private, max-age=300");
      return reply.send(tracks);
    } catch (error) {
      if (error instanceof EgressError) {
        return reply
          .code(error.status)
          .header("cache-control", "no-store")
          .send({ error: error.message });
      }
      request.log.warn({ err: error, target }, "track listing failed");
      return reply.send([]);
    }
  };
  app.get("/tracks/*", { config: { rateLimit: RATE_LIMIT } }, handleTracks);

  app.get("/subtitles.vtt", { config: { rateLimit: RATE_LIMIT } }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const from = String(query.from || "");
    if (!from) return reply.code(400).send({ error: "missing from" });
    try {
      const response = await safeFetch(
        from,
        {
          method: "GET",
          headers: { "user-agent": "NuvioWeb/1.0", accept: "text/vtt, text/plain, */*" }
        },
        {
          allowPrivate: app.config.ALLOW_PRIVATE_TARGETS,
          timeoutMs: SUBTITLE_TIMEOUT_MS,
          maxRedirects: 5
        }
      );
      if (response.status >= 400) {
        await response.body?.cancel().catch(() => null);
        return reply
          .code(502)
          .header("cache-control", "no-store")
          .send({ error: `subtitle source returned ${response.status}` });
      }
      if (Number(response.headers.get("content-length") || 0) > SUBTITLE_MAX_BYTES) {
        await response.body?.cancel().catch(() => null);
        return reply
          .code(502)
          .header("cache-control", "no-store")
          .send({ error: "subtitle file is too large" });
      }
      const chunks: Buffer[] = [];
      let length = 0;
      if (response.body) {
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          length += value.byteLength;
          if (length > SUBTITLE_MAX_BYTES) {
            await reader.cancel().catch(() => null);
            return reply
              .code(502)
              .header("cache-control", "no-store")
              .send({ error: "subtitle file is too large" });
          }
          chunks.push(Buffer.from(value));
        }
      }
      const vtt = toWebVtt(decodeSubtitleBytes(Buffer.concat(chunks)));
      reply.header("cache-control", "private, max-age=3600");
      reply.header("x-content-type-options", "nosniff");
      return reply.type("text/vtt; charset=utf-8").send(vtt);
    } catch (error) {
      if (error instanceof EgressError) {
        return reply
          .code(error.status)
          .header("cache-control", "no-store")
          .send({ error: error.message });
      }
      request.log.warn({ err: error, target: from }, "subtitle fetch failed");
      return reply
        .code(502)
        .header("cache-control", "no-store")
        .send({ error: "subtitle fetch failed" });
    }
  });
}
