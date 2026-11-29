// ffprobe-based playability decision for the stream relay.
//
//   direct  the browser can play container + codecs as-is → passthrough
//   remux   Matroska carrying browser codecs → `-c copy` into fragmented MP4
//   hls     anything else → transcode to H.264/AAC HLS
//
// `decideProbe` is a pure function of the ffprobe JSON so the table can be
// unit-tested; `probeSource` runs ffprobe with the h= headers and caches the
// decision for ten minutes per URL+headers.
import { spawn } from "node:child_process";

export type RelayMode = "direct" | "remux" | "hls";

export interface ProbeDecision {
  mode: RelayMode;
  container: string | null;
  videoCodec: string | null;
  audioCodec: string | null;
  durationMs: number | null;
  /** True when ffprobe failed; the caller falls back to `direct`. */
  probeFailed?: boolean;
}

export interface FfprobeStream {
  index?: number;
  codec_type?: string;
  codec_name?: string;
  duration?: string | number;
  disposition?: Record<string, number>;
  tags?: Record<string, string>;
}

export interface FfprobeFormat {
  filename?: string;
  format_name?: string;
  format_long_name?: string;
  duration?: string | number;
}

export interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: FfprobeFormat;
}

const MP4_CONTAINERS = new Set(["mov", "mp4", "m4a", "3gp", "3g2", "mj2", "m4v"]);
const BROWSER_VIDEO = new Set(["h264", "vp8", "vp9", "av1"]);
const BROWSER_AUDIO = new Set(["aac", "mp3", "opus", "vorbis", "flac"]);
// Codecs that are legal inside WebM (a Matroska profile) – Chrome/Firefox
// demux those natively even when the file is named .mkv.
const WEBM_VIDEO = new Set(["vp8", "vp9", "av1"]);
const WEBM_AUDIO = new Set(["opus", "vorbis"]);
// Codecs ffmpeg can copy into an MP4 the browsers accept (vp8/vorbis are not).
const MP4_REMUX_VIDEO = new Set(["h264", "vp9", "av1"]);
const MP4_REMUX_AUDIO = new Set(["aac", "mp3", "opus", "flac"]);

function lower(value: unknown): string | null {
  const text = String(value ?? "")
    .trim()
    .toLowerCase();
  return text || null;
}

/** Normalises ffprobe's comma-separated format_name into one container label. */
export function normalizeContainer(format: FfprobeFormat | undefined): string | null {
  const names = String(format?.format_name || "")
    .toLowerCase()
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  if (!names.length) return null;
  if (names.some((name) => MP4_CONTAINERS.has(name))) {
    const file = String(format?.filename || "")
      .toLowerCase()
      .split("?")[0];
    if (/\.mov$/.test(file)) return "mov";
    if (/\.m4v$/.test(file)) return "m4v";
    return "mp4";
  }
  if (names.includes("matroska") || names.includes("webm")) {
    const file = String(format?.filename || "")
      .toLowerCase()
      .split("?")[0];
    return /\.webm$/.test(file) ? "webm" : "matroska";
  }
  if (names.includes("hls") || names.includes("applehttp")) return "hls";
  if (names.includes("mpegts")) return "mpegts";
  if (names.includes("avi")) return "avi";
  if (names.includes("asf")) return "asf";
  if (names.includes("flv")) return "flv";
  if (names.includes("mpeg") || names.includes("mpegvideo")) return "mpeg";
  return names[0];
}

/** First stream of a type, preferring the one flagged as default. */
export function pickStream(
  streams: FfprobeStream[] | undefined,
  type: "video" | "audio"
): FfprobeStream | null {
  const list = (streams || []).filter((stream) => stream.codec_type === type);
  if (!list.length) return null;
  if (type === "video") {
    // Cover art / thumbnails are attached pictures, not the movie.
    const real = list.filter((stream) => !stream.disposition?.attached_pic);
    if (real.length) return real[0];
  }
  return list.find((stream) => stream.disposition?.default) || list[0];
}

function durationMs(output: FfprobeOutput, video: FfprobeStream | null): number | null {
  const candidates = [output.format?.duration, video?.duration];
  for (const candidate of candidates) {
    const seconds = Number(candidate);
    if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1000);
  }
  return null;
}

export function decideProbe(output: FfprobeOutput): ProbeDecision {
  const streams = Array.isArray(output?.streams) ? output.streams : [];
  const video = pickStream(streams, "video");
  const audio = pickStream(streams, "audio");
  const container = normalizeContainer(output?.format);
  const videoCodec = lower(video?.codec_name);
  const audioCodec = lower(audio?.codec_name);
  const base = { container, videoCodec, audioCodec, durationMs: durationMs(output || {}, video) };

  if (!videoCodec) {
    // Audio-only or unreadable: let the browser try unless it is clearly unplayable.
    const audioOk = !audioCodec || BROWSER_AUDIO.has(audioCodec);
    const containerOk =
      container === "mp4" ||
      container === "mov" ||
      container === "m4v" ||
      container === "webm" ||
      container === "matroska";
    return { ...base, mode: audioOk && containerOk ? "direct" : "hls" };
  }

  const browserVideo = BROWSER_VIDEO.has(videoCodec);
  const browserAudio = !audioCodec || BROWSER_AUDIO.has(audioCodec);

  if (container === "mp4" || container === "mov" || container === "m4v" || container === "webm") {
    return { ...base, mode: browserVideo && browserAudio ? "direct" : "hls" };
  }
  if (container === "matroska") {
    if (WEBM_VIDEO.has(videoCodec) && (!audioCodec || WEBM_AUDIO.has(audioCodec))) {
      return { ...base, mode: "direct" };
    }
    if (MP4_REMUX_VIDEO.has(videoCodec) && (!audioCodec || MP4_REMUX_AUDIO.has(audioCodec))) {
      return { ...base, mode: "remux" };
    }
    return { ...base, mode: "hls" };
  }
  return { ...base, mode: "hls" };
}

export const DIRECT_FALLBACK: ProbeDecision = {
  mode: "direct",
  container: null,
  videoCodec: null,
  audioCodec: null,
  durationMs: null,
  probeFailed: true
};

/** ffmpeg/ffprobe take headers as one CRLF-separated string. */
export function formatFfmpegHeaders(headers: Record<string, string>): string {
  return Object.entries(headers)
    .filter(([name, value]) => name && value && !/[\r\n]/.test(name) && !/[\r\n]/.test(value))
    .map(([name, value]) => `${name}: ${value}\r\n`)
    .join("");
}

export interface RunFfprobeOptions {
  ffprobePath: string;
  timeoutMs?: number;
}

export class FfprobeError extends Error {
  constructor(
    message: string,
    public readonly stderr: string
  ) {
    super(message);
    this.name = "FfprobeError";
  }
}

export function runFfprobe(
  url: string,
  headers: Record<string, string>,
  options: RunFfprobeOptions
): Promise<FfprobeOutput> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const args = [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_streams",
    "-show_format",
    // Never let a redirect pull in file:, concat:, data: or other local protocols.
    "-protocol_whitelist",
    "http,https,tcp,tls",
    "-rw_timeout",
    String(Math.min(timeoutMs, 20_000) * 1000)
  ];
  const headerBlock = formatFfmpegHeaders(headers);
  if (headerBlock) args.push("-headers", headerBlock);
  args.push("-i", url);

  return new Promise((resolve, reject) => {
    const child = spawn(options.ffprobePath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new FfprobeError("ffprobe timed out", stderr.slice(-2000)));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < 4 * 1024 * 1024) stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-8000);
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new FfprobeError(`ffprobe could not be started: ${error.message}`, stderr));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new FfprobeError(`ffprobe exited with ${code}`, stderr.slice(-2000)));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as FfprobeOutput);
      } catch (_) {
        reject(new FfprobeError("ffprobe produced invalid json", stderr.slice(-2000)));
      }
    });
  });
}

interface CacheEntry {
  decision: ProbeDecision;
  expires: number;
}

export interface ProbeCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
}

export function probeCacheKey(url: string, headers: Record<string, string>): string {
  const sorted = Object.keys(headers)
    .sort((a, b) => a.localeCompare(b))
    .map((key) => `${key.toLowerCase()}=${headers[key]}`);
  return `${url}\n${sorted.join("\n")}`;
}

export class ProbeCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(options: ProbeCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? 10 * 60 * 1000;
    this.maxEntries = options.maxEntries ?? 500;
  }

  get(key: string): ProbeDecision | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expires <= Date.now()) {
      this.entries.delete(key);
      return null;
    }
    return entry.decision;
  }

  set(key: string, decision: ProbeDecision): void {
    if (this.entries.size >= this.maxEntries) {
      const [oldest] = this.entries.keys();
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { decision, expires: Date.now() + this.ttlMs });
  }

  clear(): void {
    this.entries.clear();
  }
}

export interface ProbeSourceOptions extends RunFfprobeOptions {
  cache?: ProbeCache;
  /** Called with the ffprobe error so the route can log it. */
  onError?: (error: FfprobeError) => void;
}

/** Probes `url` (already validated by the egress layer) and decides the mode. */
export async function probeSource(
  url: string,
  headers: Record<string, string>,
  options: ProbeSourceOptions
): Promise<ProbeDecision> {
  const key = probeCacheKey(url, headers);
  const cached = options.cache?.get(key);
  if (cached) return cached;
  let decision: ProbeDecision;
  try {
    decision = decideProbe(await runFfprobe(url, headers, options));
  } catch (error) {
    options.onError?.(error instanceof FfprobeError ? error : new FfprobeError(String(error), ""));
    decision = { ...DIRECT_FALLBACK };
  }
  options.cache?.set(key, decision);
  return decision;
}
