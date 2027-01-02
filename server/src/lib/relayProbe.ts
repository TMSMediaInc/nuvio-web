// ffprobe-based playability decision for the stream relay.
//
//   direct  the browser can play container + codecs as-is → passthrough
//   hls     everything else → an on-demand HLS session (lib/relaySessions):
//           the video is copied when the browser can decode it and encoded
//           otherwise, every audio track becomes an AAC rendition the player
//           can switch between, text subtitle tracks become WebVTT renditions.
//
// `decideProbe` is a pure function of the ffprobe JSON (plus the client's
// decode capabilities) so the table can be unit-tested; `probeSource` runs
// ffprobe with the h= headers and caches the decision for ten minutes per
// URL + headers + capabilities.
import { spawn } from "node:child_process";

export type RelayMode = "direct" | "hls";

/** Decode abilities the browser reported with the probe (nuvioCaps=). */
export interface ClientCaps {
  /** `<video>`/MSE can decode HEVC (Safari, Chrome with hardware decode). */
  hevc: boolean;
  /** `<video>` can decode Dolby Digital in MP4 (Safari). */
  ac3: boolean;
  eac3: boolean;
}

export const NO_CAPS: ClientCaps = { hevc: false, ac3: false, eac3: false };

export function parseClientCaps(value: string | null | undefined): ClientCaps {
  const set = new Set(
    String(value || "")
      .toLowerCase()
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)
  );
  return { hevc: set.has("hevc"), ac3: set.has("ac3"), eac3: set.has("eac3") };
}

export interface ProbeVideo {
  /** Absolute ffprobe stream index (for -map 0:<index>). */
  index: number;
  codec: string;
  profile: string | null;
  level: number | null;
  pixFmt: string | null;
  width: number | null;
  height: number | null;
  /** True for HDR transfer functions (PQ / HLG): the encoder tone-maps. */
  hdr: boolean;
  /** Dolby Vision profile when the stream carries a DOVI configuration record. */
  dolbyVisionProfile: number | null;
  /** The browser can decode this stream as-is → `-c:v copy`. */
  copyable: boolean;
  /** HLS CODECS attribute for a copied stream (null when it must be encoded). */
  codecsAttribute: string | null;
}

export interface ProbeAudio {
  index: number;
  codec: string;
  language: string | null;
  title: string | null;
  channels: number | null;
  channelLayout: string | null;
  isDefault: boolean;
  /** AAC the browser already plays → `-c:a copy` for this rendition. */
  copyable: boolean;
}

export interface ProbeSubtitle {
  index: number;
  codec: string;
  language: string | null;
  title: string | null;
  isDefault: boolean;
  forced: boolean;
  /** Text-based (SRT/ASS/SSA/WebVTT/tx3g): convertible to WebVTT. */
  text: boolean;
}

export interface ProbeDecision {
  mode: RelayMode;
  container: string | null;
  videoCodec: string | null;
  audioCodec: string | null;
  durationMs: number | null;
  video: ProbeVideo | null;
  audioTracks: ProbeAudio[];
  subtitleTracks: ProbeSubtitle[];
  /** True when ffprobe failed; the caller falls back to `direct`. */
  probeFailed?: boolean;
}

export interface FfprobeStream {
  index?: number;
  codec_type?: string;
  codec_name?: string;
  codec_tag_string?: string;
  profile?: string;
  level?: number;
  pix_fmt?: string;
  width?: number;
  height?: number;
  channels?: number;
  channel_layout?: string;
  color_transfer?: string;
  duration?: string | number;
  disposition?: Record<string, number>;
  tags?: Record<string, string>;
  side_data_list?: Array<Record<string, unknown>>;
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
const TEXT_SUBTITLES = new Set(["subrip", "srt", "ass", "ssa", "webvtt", "mov_text", "text"]);
const HDR_TRANSFERS = new Set(["smpte2084", "arib-std-b67"]);
// H.264 profiles browsers decode (8-bit 4:2:0 only).
const H264_PROFILE_IDC: Record<string, string> = {
  baseline: "42",
  "constrained baseline": "42",
  main: "4d",
  extended: "58",
  high: "64"
};

function lower(value: unknown): string | null {
  const text = String(value ?? "")
    .trim()
    .toLowerCase();
  return text || null;
}

function finite(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function tag(stream: FfprobeStream, name: string): string | null {
  const tags = stream.tags || {};
  const key = Object.keys(tags).find((candidate) => candidate.toLowerCase() === name);
  const value = key ? String(tags[key] || "").trim() : "";
  return value || null;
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

function dolbyVisionProfile(stream: FfprobeStream): number | null {
  for (const entry of stream.side_data_list || []) {
    const type = String(entry.side_data_type || "").toLowerCase();
    if (type.includes("dovi") || type.includes("dolby vision")) {
      const profile = finite(entry.dv_profile);
      if (profile !== null) return profile;
    }
  }
  return null;
}

/** HLS CODECS value for an H.264 stream from ffprobe's profile/level. */
export function h264CodecsAttribute(profile: string | null, level: number | null): string | null {
  // ffprobe omits the profile for a few odd muxings; High is the safe guess.
  const idc = profile ? H264_PROFILE_IDC[String(profile).toLowerCase()] : "64";
  if (!idc) return null;
  const constraint = /constrained/i.test(String(profile || "")) ? "e0" : "00";
  const levelValue = level && level > 0 ? level : 40;
  return `avc1.${idc}${constraint}${levelValue.toString(16).padStart(2, "0")}`;
}

/** HLS CODECS value for an HEVC stream (Main / Main 10). */
export function hevcCodecsAttribute(profile: string | null, level: number | null): string {
  const main10 = /10/.test(String(profile || ""));
  const levelValue = level && level > 0 ? level : 120;
  return main10 ? `hvc1.2.4.L${levelValue}.B0` : `hvc1.1.6.L${levelValue}.B0`;
}

function describeVideo(stream: FfprobeStream | null, caps: ClientCaps): ProbeVideo | null {
  if (!stream) return null;
  const codec = lower(stream.codec_name) || "unknown";
  const profile = stream.profile ? String(stream.profile) : null;
  const level = finite(stream.level);
  const pixFmt = lower(stream.pix_fmt);
  const hdr = HDR_TRANSFERS.has(lower(stream.color_transfer) || "");
  const dv = dolbyVisionProfile(stream);
  const eightBit420 = !pixFmt || pixFmt === "yuv420p" || pixFmt === "yuvj420p";
  let copyable = false;
  let codecsAttribute: string | null = null;
  if (codec === "h264") {
    codecsAttribute = h264CodecsAttribute(profile, level);
    copyable = Boolean(codecsAttribute) && eightBit420;
  } else if (codec === "hevc") {
    // Dolby Vision profile 5 has no backwards-compatible base layer: a plain
    // HEVC decoder shows it green/purple. Profiles 7/8 decode as HDR10/HLG.
    const dvIncompatible = dv === 5;
    copyable = caps.hevc && !dvIncompatible;
    codecsAttribute = copyable ? hevcCodecsAttribute(profile, level) : null;
  }
  return {
    index: Number(stream.index ?? 0),
    codec,
    profile,
    level,
    pixFmt,
    width: finite(stream.width),
    height: finite(stream.height),
    hdr,
    dolbyVisionProfile: dv,
    copyable,
    codecsAttribute
  };
}

function describeAudio(stream: FfprobeStream): ProbeAudio {
  const codec = lower(stream.codec_name) || "unknown";
  return {
    index: Number(stream.index ?? 0),
    codec,
    language: tag(stream, "language"),
    title: tag(stream, "title"),
    channels: finite(stream.channels),
    channelLayout: lower(stream.channel_layout),
    isDefault: Boolean(stream.disposition?.default),
    copyable: codec === "aac"
  };
}

function describeSubtitle(stream: FfprobeStream): ProbeSubtitle {
  const codec = lower(stream.codec_name) || "unknown";
  return {
    index: Number(stream.index ?? 0),
    codec,
    language: tag(stream, "language"),
    title: tag(stream, "title"),
    isDefault: Boolean(stream.disposition?.default),
    forced: Boolean(stream.disposition?.forced),
    text: TEXT_SUBTITLES.has(codec)
  };
}

function browserPlaysAudio(codec: string | null, caps: ClientCaps): boolean {
  if (!codec) return true;
  if (BROWSER_AUDIO.has(codec)) return true;
  if (codec === "ac3") return caps.ac3;
  if (codec === "eac3") return caps.eac3;
  return false;
}

export function decideProbe(output: FfprobeOutput, caps: ClientCaps = NO_CAPS): ProbeDecision {
  const streams = Array.isArray(output?.streams) ? output.streams : [];
  const videoStream = pickStream(streams, "video");
  const audioStream = pickStream(streams, "audio");
  const container = normalizeContainer(output?.format);
  const video = describeVideo(videoStream, caps);
  const audioTracks = streams.filter((s) => s.codec_type === "audio").map(describeAudio);
  const subtitleTracks = streams.filter((s) => s.codec_type === "subtitle").map(describeSubtitle);
  const videoCodec = video?.codec ?? null;
  const audioCodec = lower(audioStream?.codec_name);
  const base = {
    container,
    videoCodec,
    audioCodec,
    durationMs: durationMs(output || {}, videoStream),
    video,
    audioTracks,
    subtitleTracks
  };
  const mp4Like =
    container === "mp4" || container === "mov" || container === "m4v" || container === "webm";
  // The browser plays one audio track and cannot switch embedded ones: a
  // second track means the HLS session, which exposes every track.
  const singleAudio = audioTracks.length <= 1;

  if (!videoCodec) {
    // Audio-only or unreadable: let the browser try unless it is clearly unplayable.
    const audioOk = browserPlaysAudio(audioCodec, caps);
    const containerOk = mp4Like || container === "matroska";
    return { ...base, mode: audioOk && containerOk && singleAudio ? "direct" : "hls" };
  }

  const browserVideo =
    (BROWSER_VIDEO.has(videoCodec) && (videoCodec !== "h264" || Boolean(video?.copyable))) ||
    (videoCodec === "hevc" && Boolean(video?.copyable));
  const browserAudio = browserPlaysAudio(audioCodec, caps);
  // Safari shows no picture for HEVC tagged "hev1"; repackaging fixes the tag.
  const wrongTag = videoCodec === "hevc" && lower(videoStream?.codec_tag_string) === "hev1";

  if (mp4Like) {
    return { ...base, mode: browserVideo && !wrongTag && browserAudio && singleAudio ? "direct" : "hls" };
  }
  if (container === "matroska") {
    if (
      WEBM_VIDEO.has(videoCodec) &&
      (!audioCodec || WEBM_AUDIO.has(audioCodec)) &&
      singleAudio &&
      !caps.hevc // Safari (the hevc-capable UA) does not demux Matroska.
    ) {
      return { ...base, mode: "direct" };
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
  video: null,
  audioTracks: [],
  subtitleTracks: [],
  probeFailed: true
};

/** ffmpeg/ffprobe take headers as one CRLF-separated string. */
export function formatFfmpegHeaders(headers: Record<string, string>): string {
  return Object.entries(headers)
    .filter(([name, value]) => name && value && !/[\r\n]/.test(name) && !/[\r\n]/.test(value))
    .map(([name, value]) => `${name}: ${value}\r\n`)
    .join("");
}

export const QUICK_LOOK = ["-probesize", "1500000", "-analyzeduration", "1000000"];

export interface RunFfprobeOptions {
  ffprobePath: string;
  timeoutMs?: number;
  /** MKV and MP4 describe their tracks up front, so a short look is enough. */
  quick?: boolean;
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
  if (options.quick) args.push(...QUICK_LOOK);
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

export function probeCacheKey(
  url: string,
  headers: Record<string, string>,
  caps: ClientCaps = NO_CAPS
): string {
  const sorted = Object.keys(headers)
    .sort((a, b) => a.localeCompare(b))
    .map((key) => `${key.toLowerCase()}=${headers[key]}`);
  const capsKey = `caps=${caps.hevc ? "hevc" : ""},${caps.ac3 ? "ac3" : ""},${caps.eac3 ? "eac3" : ""}`;
  return `${url}\n${capsKey}\n${sorted.join("\n")}`;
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
  caps?: ClientCaps;
  /** Called with the ffprobe error so the route can log it. */
  onError?: (error: FfprobeError) => void;
}

/** Probes `url` (already validated by the egress layer) and decides the mode. */
export async function probeSource(
  url: string,
  headers: Record<string, string>,
  options: ProbeSourceOptions
): Promise<ProbeDecision> {
  const caps = options.caps ?? NO_CAPS;
  const key = probeCacheKey(url, headers, caps);
  const cached = options.cache?.get(key);
  if (cached) return cached;
  let decision: ProbeDecision;
  try {
    decision = decideProbe(await runFfprobe(url, headers, options), caps);
  } catch (error) {
    options.onError?.(error instanceof FfprobeError ? error : new FfprobeError(String(error), ""));
    // Not remembered: the next try may find the host in a better mood.
    return { ...DIRECT_FALLBACK };
  }
  options.cache?.set(key, decision);
  return decision;
}
