// ffmpeg process management for the stream relay: a shared slot counter for
// every encoder process, on-demand HLS sessions under
// DATA_PATH/relay-cache/<sessionId>, a reaper for idle / overlong sessions,
// and the in-memory redirect-trace store the client polls.
//
// A session is one source URL (+ headers) turned into HLS the browser plays
// through hls.js (or Safari natively):
//
//   index.m3u8      master: one video variant, an AUDIO group with one
//                   rendition per source audio track, a SUBTITLES group with
//                   one WebVTT rendition per text subtitle track
//   v.m3u8          video media playlist (server-generated, VOD, uniform
//                   segments computed from the probed duration)
//   a<i>.m3u8       audio rendition i (same layout)
//   s<i>.m3u8       subtitle rendition i (same layout)
//   0_<k>.ts        video segment k, written by ffmpeg (variant 0)
//   <i+1>_<k>.ts    audio rendition i, segment k
//   s<i>_<k>.vtt    subtitle rendition i, segment k (sliced from the WebVTT
//                   files ffmpeg writes)
//
// ffmpeg runs from a start segment onwards with the source's own timestamps
// (-copyts), so a request for a segment outside the running window simply
// restarts it at that segment: seeking works anywhere in the file without
// transcoding the whole thing first. Sources without a known duration
// (live TV) use ffmpeg's own growing EVENT playlists instead.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { QUICK_LOOK, formatFfmpegHeaders, type ProbeDecision } from "./relayProbe.js";
import { planBoundaries, type KeyframeIndex } from "./relayKeyframes.js";
import {
  buildMasterPlaylist,
  buildMediaPlaylist,
  mergeCues,
  parseVtt,
  sliceVtt,
  type VttCue
} from "./relayPlaylist.js";

export interface RelayLogger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

const noopLogger: RelayLogger = { info() {}, warn() {}, error() {} };

export class RelayBusyError extends Error {
  constructor() {
    super("relay_busy");
    this.name = "RelayBusyError";
  }
}

// ---------------------------------------------------------------------------
// Process slots

export class ProcessSlots {
  private active = 0;

  constructor(public readonly max: number) {}

  get used(): number {
    return this.active;
  }

  /** Reserves a slot or throws RelayBusyError. Call the returned fn to release. */
  acquire(): () => void {
    if (this.active >= this.max) throw new RelayBusyError();
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
    };
  }
}

// ---------------------------------------------------------------------------
// ffmpeg helpers

const HEADER_INPUT_OPTIONS = [
  "-protocol_whitelist",
  "http,https,tcp,tls,crypto,data",
  "-reconnect",
  "1",
  "-reconnect_streamed",
  "1",
  "-reconnect_on_network_error",
  "1",
  "-reconnect_on_http_error",
  "429,5xx",
  "-reconnect_delay_max",
  "5",
  "-rw_timeout",
  "20000000"
];

function inputArgs(url: string, headers: Record<string, string>, seekSeconds = 0, quick = false): string[] {
  const args = ["-hide_banner", "-nostdin", "-loglevel", "error", ...HEADER_INPUT_OPTIONS];
  if (quick) args.push(...QUICK_LOOK);
  const block = formatFfmpegHeaders(headers);
  if (block) args.push("-headers", block);
  if (seekSeconds > 0) args.push("-ss", seekSeconds.toFixed(3));
  // Keep the source timestamps: every segment carries the time it really
  // covers, whichever run produced it. (-start_at_zero would rebase them to
  // the seek point.)
  args.push("-copyts", "-i", url);
  return args;
}

// ffmpeg seeks a little early on containers it seeks by DTS (Matroska with
// B-frames): asking for the keyframe time itself lands on the previous one.
// Aim this far past the boundary, but never past the next keyframe.
const SEEK_LEAD_SECONDS = 0.5;

export function seekTarget(boundary: number, nextKeyframe: number | null): number {
  if (boundary <= 0) return 0;
  const gap = nextKeyframe !== null && nextKeyframe > boundary ? nextKeyframe - boundary : Infinity;
  return boundary + Math.min(SEEK_LEAD_SECONDS, gap / 2);
}

export interface HwAccel {
  /** Extra args placed before -i (device init). */
  pre: string[];
  /** Video encoder + its options, replacing libx264. */
  video: string[];
  /** Filters appended after the software filters (upload to the device). */
  filters: string[];
}

/** Maps FFMPEG_HWACCEL to encoder flags; unknown / empty → software libx264. */
export function hwAccelArgs(name: string | undefined): HwAccel {
  const value = String(name || "")
    .trim()
    .toLowerCase();
  switch (value) {
    case "videotoolbox":
      return {
        pre: [],
        video: [
          "-c:v",
          "h264_videotoolbox",
          "-b:v",
          "6M",
          "-maxrate",
          "8M",
          "-bufsize",
          "16M",
          "-realtime",
          "1",
          "-pix_fmt",
          "yuv420p"
        ],
        filters: []
      };
    case "nvenc":
    case "cuda":
      return {
        pre: [],
        video: [
          "-c:v",
          "h264_nvenc",
          "-preset",
          "p4",
          "-cq",
          "23",
          "-maxrate",
          "8M",
          "-bufsize",
          "16M",
          "-pix_fmt",
          "yuv420p"
        ],
        filters: []
      };
    case "qsv":
      return {
        pre: [],
        video: [
          "-c:v",
          "h264_qsv",
          "-global_quality",
          "23",
          "-maxrate",
          "8M",
          "-bufsize",
          "16M",
          "-pix_fmt",
          "nv12"
        ],
        filters: []
      };
    case "vaapi":
      return {
        pre: ["-vaapi_device", process.env.FFMPEG_VAAPI_DEVICE || "/dev/dri/renderD128"],
        video: ["-c:v", "h264_vaapi", "-qp", "23", "-maxrate", "8M", "-bufsize", "16M"],
        filters: ["format=nv12", "hwupload"]
      };
    default:
      return {
        pre: [],
        video: [
          "-c:v",
          "libx264",
          "-preset",
          "veryfast",
          "-crf",
          "22",
          "-maxrate",
          "8M",
          "-bufsize",
          "16M",
          "-pix_fmt",
          "yuv420p"
        ],
        filters: []
      };
  }
}

// Tone-map PQ/HLG to BT.709 so an 8-bit H.264 encode does not look washed out.
const TONEMAP_FILTERS = [
  "zscale=t=linear:npl=100",
  "format=gbrpf32le",
  "zscale=p=bt709",
  "tonemap=tonemap=hable:desat=0",
  "zscale=t=bt709:m=bt709:r=tv",
  "format=yuv420p"
];

// ---------------------------------------------------------------------------
// Session plan

export interface PlanVideo {
  index: number;
  copy: boolean;
  codecs: string;
  width: number | null;
  height: number | null;
  hdr: boolean;
}

export interface PlanAudio {
  index: number;
  copy: boolean;
  name: string;
  language: string | null;
  /** Channels delivered to the browser (2 when encoded). */
  channels: number;
  isDefault: boolean;
}

export interface PlanSubtitle {
  index: number;
  name: string;
  language: string | null;
  isDefault: boolean;
  forced: boolean;
}

export interface SessionPlan {
  /** No usable duration: ffmpeg writes growing EVENT playlists. */
  live: boolean;
  durationMs: number;
  segmentSeconds: number;
  segmentCount: number;
  /** Segment start times (seconds); `boundaries[0] === 0`. Empty when live. */
  boundaries: number[];
  /** Source keyframe times when the container index was readable. */
  keyframes: number[] | null;
  /** Every segment starts on a keyframe (copied video with a known index, or encoded). */
  independent: boolean;
  video: PlanVideo | null;
  audio: PlanAudio[];
  subtitles: PlanSubtitle[];
}

export interface PlanOptions {
  segmentSeconds?: number;
  keyframes?: KeyframeIndex | null;
  /** Encoded video is scaled down to this height (copied video is untouched). */
  maxHeight?: number;
}

const LANGUAGE_NAMES: Record<string, string> = {
  eng: "English",
  en: "English",
  fra: "French",
  fre: "French",
  fr: "French",
  spa: "Spanish",
  es: "Spanish",
  deu: "German",
  ger: "German",
  de: "German",
  ita: "Italian",
  it: "Italian",
  por: "Portuguese",
  pt: "Portuguese",
  jpn: "Japanese",
  ja: "Japanese",
  kor: "Korean",
  ko: "Korean",
  zho: "Chinese",
  chi: "Chinese",
  zh: "Chinese",
  rus: "Russian",
  ru: "Russian",
  hin: "Hindi",
  hi: "Hindi",
  ara: "Arabic",
  ar: "Arabic",
  nld: "Dutch",
  dut: "Dutch",
  nl: "Dutch",
  swe: "Swedish",
  sv: "Swedish",
  nor: "Norwegian",
  no: "Norwegian",
  dan: "Danish",
  da: "Danish",
  fin: "Finnish",
  fi: "Finnish",
  pol: "Polish",
  pl: "Polish",
  tur: "Turkish",
  tr: "Turkish",
  tha: "Thai",
  th: "Thai",
  vie: "Vietnamese",
  vi: "Vietnamese",
  ukr: "Ukrainian",
  uk: "Ukrainian",
  ces: "Czech",
  cze: "Czech",
  cs: "Czech",
  hun: "Hungarian",
  hu: "Hungarian",
  ell: "Greek",
  gre: "Greek",
  el: "Greek",
  heb: "Hebrew",
  he: "Hebrew",
  ind: "Indonesian",
  id: "Indonesian",
  ron: "Romanian",
  rum: "Romanian",
  ro: "Romanian",
  tam: "Tamil",
  tel: "Telugu",
  und: ""
};

const CODEC_LABELS: Record<string, string> = {
  aac: "AAC",
  ac3: "AC3",
  eac3: "EAC3",
  dts: "DTS",
  truehd: "TrueHD",
  mlp: "MLP",
  mp3: "MP3",
  mp2: "MP2",
  opus: "Opus",
  vorbis: "Vorbis",
  flac: "FLAC",
  alac: "ALAC",
  pcm_s16le: "PCM",
  pcm_s24le: "PCM"
};

function languageName(code: string | null): string {
  const key = String(code || "")
    .trim()
    .toLowerCase();
  if (!key) return "";
  if (key in LANGUAGE_NAMES) return LANGUAGE_NAMES[key];
  return key.charAt(0).toUpperCase() + key.slice(1);
}

function channelLabel(channels: number | null, layout: string | null): string {
  if (layout) {
    const match = /(\d\.\d)/.exec(layout);
    if (match) return match[1];
    if (layout === "stereo") return "2.0";
    if (layout === "mono") return "1.0";
  }
  if (channels === 6) return "5.1";
  if (channels === 8) return "7.1";
  if (channels === 2) return "2.0";
  if (channels === 1) return "1.0";
  return channels ? `${channels}ch` : "";
}

/** "English · EAC3 5.1", or the track title when the file names its tracks. */
export function audioRenditionName(
  track: ProbeDecision["audioTracks"][number],
  position: number
): string {
  const codec = CODEC_LABELS[track.codec] || track.codec.toUpperCase();
  const tech = [codec, channelLabel(track.channels, track.channelLayout)].filter(Boolean).join(" ");
  const base = track.title?.trim() || languageName(track.language) || `Audio ${position + 1}`;
  return tech ? `${base} · ${tech}` : base;
}

export function subtitleRenditionName(
  track: ProbeDecision["subtitleTracks"][number],
  position: number
): string {
  const base = track.title?.trim() || languageName(track.language) || `Subtitle ${position + 1}`;
  return track.forced ? `${base} (forced)` : base;
}

export function planSession(decision: ProbeDecision, options: PlanOptions = {}): SessionPlan {
  const durationMs = decision.durationMs ?? 0;
  // Every cut goes on ffmpeg's command line, which has a length limit.
  const segmentSeconds = Math.max(options.segmentSeconds ?? 4, Math.ceil(durationMs / 1000 / 8000));
  const live = !(durationMs > 0);
  const video = decision.video
    ? {
        index: decision.video.index,
        copy: decision.video.copyable,
        codecs: decision.video.copyable
          ? decision.video.codecsAttribute || "avc1.640028"
          : "avc1.640028",
        width: decision.video.width,
        height: decision.video.height,
        hdr: decision.video.hdr
      }
    : null;
  const audio = decision.audioTracks.map((track, position) => ({
    index: track.index,
    copy: track.copyable,
    name: audioRenditionName(track, position),
    language: track.language,
    channels: track.copyable ? track.channels || 2 : 2,
    isDefault: track.isDefault
  }));
  const subtitles = live
    ? []
    : decision.subtitleTracks
        .filter((track) => track.text)
        .map((track, position) => ({
          index: track.index,
          name: subtitleRenditionName(track, position),
          language: track.language,
          isDefault: track.isDefault,
          forced: track.forced
        }));
  const index = options.keyframes ?? null;
  const copying = Boolean(video?.copy);
  // Copied video can only be cut on its own keyframes; encoded video gets
  // keyframes forced on the uniform grid.
  const keyframes = copying && index && !index.allKeyframes ? index.times : null;
  const boundaries = live ? [] : planBoundaries(durationMs / 1000, segmentSeconds, keyframes);
  const independent = !copying || Boolean(index);
  return {
    live,
    durationMs,
    segmentSeconds,
    segmentCount: boundaries.length,
    boundaries,
    keyframes,
    independent,
    video,
    audio,
    subtitles
  };
}

export interface SessionArgsOptions {
  plan: SessionPlan;
  url: string;
  headers: Record<string, string>;
  dir: string;
  startSegment: number;
  /** Run counter; subtitle files are per run. */
  run: number;
  hwaccel?: string;
  maxHeight?: number;
  quick?: boolean;
  /** ffmpeg 7 counts segment cuts from where the run starts; older versions use the film's own clock. */
  relativeCuts?: boolean;
}

/** The ffmpeg command line for one run of a session, starting at `startSegment`. */
export function sessionArgs({
  plan,
  url,
  headers,
  dir,
  startSegment,
  run,
  hwaccel,
  maxHeight = 1080,
  quick = false,
  relativeCuts = false
}: SessionArgsOptions): string[] {
  const hw = hwAccelArgs(hwaccel);
  const boundary = plan.live ? 0 : (plan.boundaries[startSegment] ?? 0);
  const nextKeyframe = plan.keyframes?.find((time) => time > boundary + 0.001) ?? null;
  // Copied video: land on the boundary keyframe (see seekTarget). Encoded
  // video decodes from the previous keyframe and starts exactly at -ss.
  const seekSeconds = plan.live
    ? 0
    : plan.video?.copy
      ? seekTarget(boundary, nextKeyframe)
      : boundary;
  const args: string[] = [];
  if (plan.video && !plan.video.copy) args.push(...hw.pre);
  args.push(...inputArgs(url, headers, seekSeconds, quick));

  const videoArgs: string[] = [];
  if (plan.video) {
    if (plan.video.copy) {
      videoArgs.push("-c:v", "copy");
    } else {
      const filters = [`scale=w=min(iw\\,${Math.round((maxHeight * 16) / 9)}):h=-2`];
      if (plan.video.height && plan.video.height > maxHeight) {
        filters[0] = `scale=w=-2:h=${maxHeight}`;
      }
      if (plan.video.hdr) filters.push(...TONEMAP_FILTERS);
      filters.push(...hw.filters);
      videoArgs.push("-vf", filters.join(","), ...hw.video);
      // Exact keyframes on the segment boundaries (absolute times, see -copyts).
      const cuts = plan.live
        ? `expr:gte(t,n_forced*${plan.segmentSeconds})`
        : plan.boundaries
            .slice(startSegment + 1)
            .map((time) => time.toFixed(3))
            .join(",");
      if (cuts) videoArgs.push("-force_key_frames", cuts);
    }
  }
  const audioArgs = (position: number): string[] =>
    plan.audio[position].copy ? ["-c:a", "copy"] : ["-c:a", "aac", "-ac", "2", "-b:a", "192k"];

  if (plan.live) {
    // Live: ffmpeg's own sliding playlists, one variant per stream so hls.js
    // can switch audio without reloading video.
    if (plan.video) args.push("-map", `0:${plan.video.index}`);
    plan.audio.forEach((track) => args.push("-map", `0:${track.index}`));
    args.push(...videoArgs);
    plan.audio.forEach((track, position) => {
      const [codecFlag, ...rest] = audioArgs(position);
      args.push(`${codecFlag}:${position}`, rest[0]);
      if (!track.copy) args.push(`-ac:a:${position}`, "2", `-b:a:${position}`, "192k");
    });
    const map: string[] = [];
    if (plan.video) map.push(plan.audio.length ? "v:0,agroup:aud" : "v:0");
    plan.audio.forEach((_, position) => {
      map.push(plan.video ? `a:${position},agroup:aud` : `a:${position}`);
    });
    args.push("-sn", "-dn", "-muxdelay", "0", "-muxpreload", "0", "-f", "hls");
    args.push("-hls_time", String(plan.segmentSeconds), "-hls_list_size", "90");
    args.push("-hls_flags", "independent_segments+temp_file+delete_segments");
    args.push("-hls_ts_options", "mpegts_copyts=1");
    args.push(
      "-hls_segment_type",
      "mpegts",
      "-var_stream_map",
      map.join(" "),
      "-hls_segment_filename",
      path.join(dir, "%v_%05d.ts"),
      path.join(dir, "%v.m3u8")
    );
    return args;
  }

  // VOD: one segment muxer per variant, all cutting at the planned boundary
  // times, so the playlists written up front describe exactly these files.
  const cutTimes = plan.boundaries
    .slice(startSegment + 1)
    .map((time) => (relativeCuts ? time - boundary : time).toFixed(3))
    .join(",");
  const segmenter = (pattern: string): string[] => [
    "-f",
    "segment",
    "-segment_format",
    "mpegts",
    "-segment_format_options",
    "mpegts_copyts=1",
    ...(cutTimes ? ["-segment_times", cutTimes] : []),
    "-segment_time_delta",
    "0.1",
    ...(plan.independent ? [] : ["-break_non_keyframes", "1"]),
    "-reset_timestamps",
    "0",
    "-segment_start_number",
    String(startSegment),
    "-muxdelay",
    "0",
    "-muxpreload",
    "0",
    path.join(dir, pattern)
  ];
  if (plan.video) {
    args.push(
      "-map",
      `0:${plan.video.index}`,
      ...videoArgs,
      "-sn",
      "-dn",
      ...segmenter("0_%05d.ts")
    );
  }
  plan.audio.forEach((track, position) => {
    const variant = position + (plan.video ? 1 : 0);
    args.push("-map", `0:${track.index}`, ...audioArgs(position), "-sn", "-dn");
    args.push(...segmenter(`${variant}_%05d.ts`));
  });

  // Text subtitles: one WebVTT output per track, flushed per cue so a
  // segment can be sliced as soon as the video reached it.
  plan.subtitles.forEach((track, position) => {
    args.push(
      "-map",
      `0:${track.index}`,
      "-c:s",
      "webvtt",
      "-flush_packets",
      "1",
      "-f",
      "webvtt",
      path.join(dir, `s${position}.r${run}.vtt`)
    );
  });
  return args;
}

export interface SpawnedFfmpeg {
  child: ChildProcess;
  /** Last ~4 KiB of stderr, for failure logs. */
  stderrTail(): string;
  /** Resolves with the exit code (or null when signalled). */
  exit: Promise<number | null>;
  kill(): void;
  /** Stops at once; whatever it was writing is unfinished. */
  killNow(): void;
  /** Holds the download while the viewer is far behind it. */
  setPaused(paused: boolean): void;
}

export function spawnFfmpeg(
  ffmpegPath: string,
  args: string[],
  stdout: "pipe" | "ignore"
): SpawnedFfmpeg {
  const child = spawn(ffmpegPath, args, { stdio: ["ignore", stdout, "pipe"], windowsHide: true });
  let tail = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    tail = (tail + chunk).slice(-4096);
  });
  const exit = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", (code) => resolve(code));
  });
  let killed = false;
  let held = false;
  const alive = () => child.pid !== undefined && child.exitCode === null && child.signalCode === null;
  const setPaused = (paused: boolean) => {
    if (held === paused || !alive()) return;
    held = paused;
    child.kill(paused ? "SIGSTOP" : "SIGCONT");
  };
  const killNow = () => {
    killed = true;
    if (alive()) child.kill("SIGKILL");
  };
  const kill = () => {
    if (killed) return;
    killed = true;
    setPaused(false);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      const hard = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 3000);
      hard.unref();
    }
  };
  return { child, stderrTail: () => tail, exit, kill, killNow, setPaused };
}

// ---------------------------------------------------------------------------
// HLS sessions

export type RunState = "running" | "ended" | "failed";

export interface SessionRun {
  no: number;
  startSegment: number;
  state: RunState;
  process: SpawnedFfmpeg;
  release: () => void;
  error: string | null;
  startedAt: number;
  endedAt: number;
}

export interface SessionInput {
  url: string;
  headers: Record<string, string>;
}

export interface SessionOptions {
  refresh?: () => Promise<SessionInput | null>;
  quick?: boolean;
}

export interface HlsSession {
  id: string;
  sourceUrl: string;
  headers: Record<string, string>;
  plan: SessionPlan;
  dir: string;
  createdAt: number;
  lastAccess: number;
  /** The segment the client asked for last: where the viewer is. */
  lastRequested: number;
  /** Runs in a row that failed without delivering anything. */
  failures: number;
  /** Looks the source up again when its address stopped working. */
  refresh: (() => Promise<SessionInput | null>) | null;
  quick: boolean;
  run: SessionRun | null;
  runs: number;
  /** A restart in flight; concurrent segment requests wait on it. */
  restarting: Promise<void> | null;
  ended: boolean;
}

export interface HlsSessionManagerOptions {
  ffmpegPath: string;
  cacheDir: string;
  /** Conversions that encode video. */
  slots: ProcessSlots;
  /** Conversions that only repackage it, which is light work (default: three per encoding slot). */
  copySlots?: ProcessSlots;
  /** Seconds of video prepared ahead of the viewer before the download waits. */
  aheadSeconds?: number;
  idleTimeoutMs: number;
  maxDurationMs: number;
  segmentSeconds?: number;
  maxHeight?: number;
  hwaccel?: string;
  logger?: RelayLogger;
  /** Sessions never started are dropped after this long (default 10 min). */
  pendingTtlMs?: number;
  reaperIntervalMs?: number;
  /** How long a segment request waits for ffmpeg before giving up. */
  segmentWaitMs?: number;
  /** Segments kept behind the newest requested one before pruning. */
  keepBehind?: number;
  /** A request this many segments past the produced ones restarts ffmpeg. */
  restartAhead?: number;
}

const MAX_FAILURES = 4;
const SESSION_ID = /^[0-9a-f]{32}$/;
const SEGMENT_NAME = /^(\d{1,2})_(\d{1,8})\.ts$/;
const VTT_SEGMENT_NAME = /^s(\d{1,2})_(\d{1,8})\.vtt$/;
const PLAYLIST_NAME = /^(index|v|a\d{1,2}|s\d{1,2}|\d{1,2})\.m3u8$/;

export function isSessionId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID.test(value);
}

/** Only playlist / segment names the session can answer; `..`, slashes and others are rejected. */
export function isServableFile(name: string): boolean {
  return PLAYLIST_NAME.test(name) || SEGMENT_NAME.test(name) || VTT_SEGMENT_NAME.test(name);
}

export type SegmentResult =
  | { status: "file"; path: string; contentType: string }
  | { status: "body"; body: string; contentType: string }
  | { status: "not_found" }
  | { status: "failed" }
  | { status: "not_ready" }
  | { status: "busy" };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class HlsSessionManager {
  private readonly sessions = new Map<string, HlsSession>();
  private readonly logger: RelayLogger;
  private timer: NodeJS.Timeout | null = null;
  private readonly pendingTtlMs: number;
  private readonly segmentWaitMs: number;
  private readonly keepBehind: number;
  private readonly restartAhead: number;
  private readonly copySlots: ProcessSlots;
  private readonly aheadSeconds: number;
  private relativeCuts = false;
  private throttleTimer: NodeJS.Timeout | null = null;

  constructor(private readonly options: HlsSessionManagerOptions) {
    this.logger = options.logger ?? noopLogger;
    this.pendingTtlMs = options.pendingTtlMs ?? 10 * 60 * 1000;
    this.segmentWaitMs = options.segmentWaitMs ?? 45_000;
    this.keepBehind = options.keepBehind ?? 45;
    this.restartAhead = options.restartAhead ?? 10;
    this.copySlots = options.copySlots ?? new ProcessSlots(options.slots.max * 3);
    this.aheadSeconds = options.aheadSeconds ?? 150;
  }

  /** Wipes stale cache from previous runs and starts the reaper. */
  async start(): Promise<void> {
    await fsp.rm(this.options.cacheDir, { recursive: true, force: true }).catch(() => null);
    await fsp.mkdir(this.options.cacheDir, { recursive: true });
    const version = await new Promise<string>((resolve) =>
      execFile(this.options.ffmpegPath, ["-version"], (_error, stdout) => resolve(String(stdout)))
    );
    this.relativeCuts = Number(/^ffmpeg version n?(\d+)/.exec(version)?.[1] ?? 0) >= 7;
    const interval = this.options.reaperIntervalMs ?? 5000;
    this.timer = setInterval(() => this.reap(), interval);
    this.timer.unref();
    this.throttleTimer = setInterval(() => {
      for (const session of this.sessions.values()) this.throttle(session);
    }, 1000);
    this.throttleTimer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.throttleTimer) clearInterval(this.throttleTimer);
    this.throttleTimer = null;
    await Promise.all([...this.sessions.keys()].map((id) => this.destroy(id)));
  }

  get size(): number {
    return this.sessions.size;
  }

  create(
    sourceUrl: string,
    headers: Record<string, string>,
    decision: ProbeDecision,
    keyframes: KeyframeIndex | null = null,
    options: SessionOptions = {}
  ): HlsSession {
    const id = crypto.randomBytes(16).toString("hex");
    const now = Date.now();
    const plan = planSession(decision, {
      segmentSeconds: this.options.segmentSeconds,
      maxHeight: this.options.maxHeight,
      keyframes
    });
    const session: HlsSession = {
      id,
      sourceUrl,
      headers,
      plan,
      dir: path.join(this.options.cacheDir, id),
      createdAt: now,
      lastAccess: now,
      lastRequested: 0,
      failures: 0,
      refresh: options.refresh ?? null,
      quick: options.quick ?? false,
      run: null,
      runs: 0,
      restarting: null,
      ended: false
    };
    this.sessions.set(id, session);
    return session;
  }

  /** Starts converting before the player asks, at the place it will start from. */
  prewarm(session: HlsSession, seconds: number): void {
    if (session.plan.live) return;
    const later = session.plan.boundaries.findIndex((time) => time > seconds + 0.01);
    const index = later < 0 ? session.plan.segmentCount - 1 : Math.max(0, later - 1);
    session.lastRequested = index;
    // A failure here is found, and retried, by the first request.
    this.restart(session, index).catch(() => null);
  }

  get(id: string): HlsSession | null {
    return this.sessions.get(id) ?? null;
  }

  touch(session: HlsSession): void {
    session.lastAccess = Date.now();
  }

  // -- playlists ----------------------------------------------------------

  /** Returns the playlist text for `name`, or null when the name is unknown. */
  async playlist(session: HlsSession, name: string): Promise<SegmentResult> {
    const { plan } = session;
    const contentType = "application/vnd.apple.mpegurl";
    if (name === "index.m3u8") {
      const body = buildMasterPlaylist({
        video: plan.video
          ? {
              codecs: plan.video.codecs,
              width: plan.video.width,
              height: plan.video.height,
              bandwidth: 8_000_000,
              uri: plan.live ? "0.m3u8" : "v.m3u8"
            }
          : null,
        audio: plan.audio.map((track, position) => ({
          name: track.name,
          language: track.language,
          channels: track.channels,
          isDefault: track.isDefault,
          uri: plan.live ? `${position + (plan.video ? 1 : 0)}.m3u8` : `a${position}.m3u8`
        })),
        subtitles: plan.subtitles.map((track, position) => ({
          name: track.name,
          language: track.language,
          isDefault: track.isDefault,
          forced: track.forced,
          uri: `s${position}.m3u8`
        })),
        audioOnlyUri: plan.audio.length ? (plan.live ? "0.m3u8" : "a0.m3u8") : null
      });
      if (plan.live) {
        // Live: ffmpeg must be running before the player asks for 0.m3u8.
        try {
          await this.ensureRun(session, 0);
        } catch (error) {
          if (error instanceof RelayBusyError) return { status: "busy" };
          throw error;
        }
      }
      return { status: "body", body, contentType };
    }

    if (plan.live) {
      // ffmpeg's own EVENT playlists (names are the variant numbers).
      if (!/^\d{1,2}\.m3u8$/.test(name)) return { status: "not_found" };
      const file = path.join(session.dir, name);
      const ready = await this.waitForFile(session, file, 15_000);
      if (!ready)
        return session.run?.state === "failed" ? { status: "failed" } : { status: "not_ready" };
      try {
        return { status: "body", body: await fsp.readFile(file, "utf8"), contentType };
      } catch (_) {
        return { status: "failed" };
      }
    }

    let uri: ((k: number) => string) | null = null;
    if (name === "v.m3u8" && plan.video) uri = (k) => `0_${String(k).padStart(5, "0")}.ts`;
    const audioMatch = /^a(\d{1,2})\.m3u8$/.exec(name);
    if (audioMatch) {
      const position = Number(audioMatch[1]);
      if (position < plan.audio.length) {
        const variant = position + (plan.video ? 1 : 0);
        uri = (k) => `${variant}_${String(k).padStart(5, "0")}.ts`;
      }
    }
    const subMatch = /^s(\d{1,2})\.m3u8$/.exec(name);
    if (subMatch) {
      const position = Number(subMatch[1]);
      if (position < plan.subtitles.length) uri = (k) => `s${position}_${k}.vtt`;
    }
    if (!uri) return { status: "not_found" };
    return {
      status: "body",
      body: buildMediaPlaylist({
        durationMs: plan.durationMs,
        boundaries: plan.boundaries,
        independent: plan.independent,
        uri
      }),
      contentType
    };
  }

  // -- segments -----------------------------------------------------------

  async segment(session: HlsSession, name: string): Promise<SegmentResult> {
    const { plan } = session;
    const tsMatch = SEGMENT_NAME.exec(name);
    if (tsMatch) {
      const variant = Number(tsMatch[1]);
      const index = Number(tsMatch[2]);
      const variantCount = plan.audio.length + (plan.video ? 1 : 0);
      if (variant >= variantCount) return { status: "not_found" };
      if (!plan.live && index >= plan.segmentCount) return { status: "not_found" };
      const file = path.join(session.dir, name);
      const outcome = await this.ensureSegment(session, index, file);
      if (outcome !== "ok") return { status: outcome };
      return { status: "file", path: file, contentType: "video/mp2t" };
    }
    const vttMatch = VTT_SEGMENT_NAME.exec(name);
    if (vttMatch && !plan.live) {
      const position = Number(vttMatch[1]);
      const index = Number(vttMatch[2]);
      if (position >= plan.subtitles.length || index >= plan.segmentCount) {
        return { status: "not_found" };
      }
      // The cues for this window exist once the video segment does.
      const videoFile = path.join(session.dir, `0_${String(index).padStart(5, "0")}.ts`);
      const outcome = await this.ensureSegment(session, index, videoFile);
      if (outcome !== "ok") return { status: outcome };
      const cues = await this.subtitleCues(session, position);
      const from = plan.boundaries[index] ?? 0;
      const to =
        index + 1 < plan.boundaries.length ? plan.boundaries[index + 1] : plan.durationMs / 1000;
      return {
        status: "body",
        body: sliceVtt(cues, from, to),
        contentType: "text/vtt; charset=utf-8"
      };
    }
    return { status: "not_found" };
  }

  private async subtitleCues(session: HlsSession, position: number): Promise<VttCue[]> {
    const runs: VttCue[][] = [];
    for (let run = 1; run <= session.runs; run += 1) {
      const file = path.join(session.dir, `s${position}.r${run}.vtt`);
      try {
        runs.push(parseVtt(await fsp.readFile(file, "utf8")));
      } catch (_) {
        // Not written (yet) by that run.
      }
    }
    return mergeCues(runs);
  }

  /**
   * Makes sure segment `index` exists at `file`: waits for the running
   * ffmpeg when it is about to produce it, restarts ffmpeg at `index` when
   * the request is outside the running window.
   */
  private async ensureSegment(
    session: HlsSession,
    index: number,
    file: string
  ): Promise<"ok" | "failed" | "not_ready" | "busy" | "not_found"> {
    session.lastRequested = index;
    const deadline = Date.now() + this.segmentWaitMs;
    let restarted = false;
    while (Date.now() < deadline) {
      if (this.isSegmentComplete(session, file)) {
        session.failures = 0;
        return "ok";
      }
      if (session.ended) return "not_found";
      if (session.restarting) {
        await session.restarting.catch(() => null);
        continue;
      }
      const run = session.run;
      if (session.plan.live) {
        if (!run) {
          try {
            await this.ensureRun(session, 0);
          } catch (error) {
            if (error instanceof RelayBusyError) return "busy";
            throw error;
          }
        } else if (run.state === "failed") {
          return "failed";
        } else if (run.state === "ended") {
          return "not_found";
        }
        await sleep(200);
        continue;
      }
      if (run && run.state === "running") {
        const head = Math.max(this.producedHead(session, run), run.startSegment);
        if (index >= run.startSegment && index <= head + this.restartAhead) {
          this.throttle(session);
          await sleep(75);
          continue;
        }
      } else if (run && run.state === "failed") {
        // The source dropped out. Later requests may find it back.
        if (session.failures >= MAX_FAILURES) {
          if (Date.now() - run.endedAt < 8000) return "failed";
          session.failures = 0;
        }
      } else if (run && restarted) {
        // The run started for this request ended without the file: the source is shorter than probed.
        return "not_found";
      }
      try {
        await this.restart(session, index);
        restarted = true;
      } catch (error) {
        if (error instanceof RelayBusyError) return "busy";
        throw error;
      }
    }
    return this.isSegmentComplete(session, file) ? "ok" : "not_ready";
  }

  /**
   * The file each variant's muxer has open: the newest one written since the run started. Files of
   * earlier runs may lie ahead of it, and are overwritten when the run gets there.
   */
  private openFiles(session: HlsSession, run: SessionRun): Map<number, { index: number; time: number }> {
    const open = new Map<number, { index: number; time: number }>();
    let names: string[];
    try {
      names = fs.readdirSync(session.dir);
    } catch (_) {
      return open;
    }
    for (const name of names) {
      const match = SEGMENT_NAME.exec(name);
      if (!match) continue;
      const index = Number(match[2]);
      if (index < run.startSegment) continue;
      const time = fs.statSync(path.join(session.dir, name), { throwIfNoEntry: false })?.mtimeMs ?? 0;
      if (time < run.startedAt - 20) continue;
      const variant = Number(match[1]);
      const newest = open.get(variant);
      if (!newest || time > newest.time || (time === newest.time && index > newest.index))
        open.set(variant, { index, time });
    }
    return open;
  }

  /** A segment is complete once ffmpeg has moved on to another one, or has finished. */
  private isSegmentComplete(session: HlsSession, file: string): boolean {
    if (session.restarting || !fs.existsSync(file)) return false;
    const run = session.run;
    if (!run || run.state !== "running" || session.plan.live) return true;
    const match = SEGMENT_NAME.exec(path.basename(file));
    return !match || this.openFiles(session, run).get(Number(match[1]))?.index !== Number(match[2]);
  }

  /** The segment this run is writing now. */
  private producedHead(session: HlsSession, run: SessionRun): number {
    const open = this.openFiles(session, run);
    return (open.get(0) ?? [...open.values()][0])?.index ?? -1;
  }

  /** A run that was cut short leaves the segments it was writing unfinished. */
  private discardOpen(session: HlsSession, run: SessionRun): void {
    for (const [variant, { index }] of this.openFiles(session, run))
      fs.rmSync(path.join(session.dir, `${variant}_${String(index).padStart(5, "0")}.ts`), { force: true });
  }

  /** Stays a few minutes ahead of the viewer instead of fetching the whole film at full speed. */
  private throttle(session: HlsSession): void {
    const run = session.run;
    if (!run || run.state !== "running" || session.plan.live) return;
    const { boundaries } = session.plan;
    const head = this.producedHead(session, run);
    if (head < 0) return;
    const ahead = (boundaries[head] ?? 0) - (boundaries[session.lastRequested] ?? 0);
    if (ahead > this.aheadSeconds) run.process.setPaused(true);
    else if (ahead < this.aheadSeconds * 0.7) run.process.setPaused(false);
  }

  /** Makes room by dropping a session nobody has touched for a while (players check in every 30 s). */
  private acquire(session: HlsSession): () => void {
    const light = !session.plan.video || session.plan.video.copy;
    const slots = light ? this.copySlots : this.options.slots;
    try {
      return slots.acquire();
    } catch (error) {
      const idle = [...this.sessions.values()]
        .filter(
          (other) =>
            other !== session &&
            other.run?.state === "running" &&
            (!other.plan.video || other.plan.video.copy) === light &&
            Date.now() - other.lastAccess > 75_000
        )
        .sort((a, b) => a.lastAccess - b.lastAccess)[0];
      if (!idle) throw error;
      void this.destroy(idle.id);
      return slots.acquire();
    }
  }

  private async restart(session: HlsSession, startSegment: number): Promise<void> {
    if (session.restarting) return session.restarting;
    const work = (async () => {
      const previous = session.run;
      if (previous) {
        if (previous.state === "running") {
          previous.state = "ended";
          previous.process.killNow();
          // Some hosts allow one connection at a time.
          await previous.process.exit;
          this.discardOpen(session, previous);
        } else if (previous.state === "failed" && session.failures > 0) {
          await sleep(500 * 2 ** session.failures);
          const input = await session.refresh?.().catch(() => null);
          if (input) Object.assign(session, { sourceUrl: input.url, headers: input.headers });
        }
        previous.release();
        session.run = null;
      }
      if (session.ended) return;
      await this.ensureRun(session, startSegment);
    })();
    session.restarting = work;
    try {
      await work;
    } finally {
      session.restarting = null;
    }
  }

  /** Starts ffmpeg for the session at `startSegment`. Throws RelayBusyError when no slot is free. */
  private async ensureRun(session: HlsSession, startSegment: number): Promise<void> {
    if (session.run && session.run.state === "running") return;
    const release = this.acquire(session);
    try {
      await fsp.mkdir(session.dir, { recursive: true });
    } catch (error) {
      release();
      throw error;
    }
    session.runs += 1;
    const args = sessionArgs({
      plan: session.plan,
      url: session.sourceUrl,
      headers: session.headers,
      dir: session.dir,
      startSegment,
      run: session.runs,
      hwaccel: this.options.hwaccel,
      maxHeight: this.options.maxHeight,
      quick: session.quick,
      relativeCuts: this.relativeCuts
    });
    const proc = spawnFfmpeg(this.options.ffmpegPath, args, "ignore");
    const run: SessionRun = {
      no: session.runs,
      startSegment,
      state: "running",
      process: proc,
      release,
      error: null,
      startedAt: Date.now(),
      endedAt: 0
    };
    session.run = run;
    this.logger.info(
      {
        sessionId: session.id,
        run: run.no,
        startSegment,
        videoCopy: session.plan.video?.copy ?? null,
        audioTracks: session.plan.audio.length,
        subtitleTracks: session.plan.subtitles.length,
        hwaccel: this.options.hwaccel || "software"
      },
      "relay hls run started"
    );
    proc.exit.then((code) => {
      release();
      if (run.state !== "running") return;
      run.endedAt = Date.now();
      if (code === 0) {
        run.state = "ended";
        this.logger.info({ sessionId: session.id, run: run.no }, "relay hls run finished");
      } else {
        this.discardOpen(session, run);
        run.state = "failed";
        session.failures += 1;
        run.error = `ffmpeg exited with ${code}`;
        this.logger.error(
          { sessionId: session.id, run: run.no, code, stderr: proc.stderrTail() },
          "relay hls run failed"
        );
      }
    });
  }

  private async waitForFile(
    session: HlsSession,
    file: string,
    timeoutMs: number
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (fs.existsSync(file)) return true;
      const run = session.run;
      if (!run || run.state === "failed") return false;
      if (run.state === "ended") return fs.existsSync(file);
      await sleep(150);
    }
    return fs.existsSync(file);
  }

  /** Resolves a servable file path inside the session dir, or null. */
  filePath(session: HlsSession, name: string): string | null {
    if (!isServableFile(name)) return null;
    const resolved = path.resolve(session.dir, name);
    if (path.dirname(resolved) !== path.resolve(session.dir)) return null;
    return resolved;
  }

  async destroy(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    session.ended = true;
    const run = session.run;
    if (run) {
      if (run.state === "running") run.state = "ended";
      run.process.kill();
      run.release();
    }
    session.run = null;
    await fsp.rm(session.dir, { recursive: true, force: true }).catch(() => null);
  }

  /** Deletes segments far behind the newest requested one (disk bound). */
  private prune(session: HlsSession): void {
    if (session.plan.live) return;
    const horizon = session.lastRequested - this.keepBehind;
    if (horizon <= 0) return;
    let names: string[];
    try {
      names = fs.readdirSync(session.dir);
    } catch (_) {
      return;
    }
    for (const name of names) {
      const match = SEGMENT_NAME.exec(name);
      if (!match) continue;
      if (Number(match[2]) < horizon) {
        fs.rm(path.join(session.dir, name), { force: true }, () => null);
      }
    }
  }

  reap(now = Date.now()): void {
    for (const session of this.sessions.values()) {
      const idle = now - session.lastAccess;
      const running = session.run?.state === "running";
      if (!session.run && session.runs === 0 && now - session.createdAt > this.pendingTtlMs) {
        void this.destroy(session.id);
      } else if (idle > this.options.idleTimeoutMs) {
        this.logger.info({ sessionId: session.id }, "relay hls session idle, removing");
        void this.destroy(session.id);
      } else if (running && now - session.createdAt > this.options.maxDurationMs) {
        this.logger.warn(
          { sessionId: session.id },
          "relay hls session exceeded max duration, removing"
        );
        void this.destroy(session.id);
      } else {
        this.prune(session);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Redirect trace reports (polled by js/core/player/proxyRedirectObserver.js)

interface TraceRecord {
  requestedUrl: string;
  sequence: number;
  resolvedUrl?: string;
  completedSequence?: number;
  touched: number;
}

export type TraceReport =
  | { status: "pending" }
  | { status: "resolved"; requestedUrl: string; resolvedUrl: string; sequence: number };

function isHttp(value: unknown): value is string {
  return typeof value === "string" && value.length <= 16384 && /^https?:\/\//i.test(value);
}

export class TraceReports {
  private readonly records = new Map<string, TraceRecord>();

  constructor(
    private readonly ttlMs = 120_000,
    private readonly maximum = 64
  ) {}

  private prune(now = Date.now()): void {
    for (const [id, record] of this.records) {
      if (now - record.touched > this.ttlMs) this.records.delete(id);
    }
  }

  /** Registers a root request; returns its sequence (0 when ignored). */
  begin(id: string | null, requestedUrl: string): number {
    if (!id || !isHttp(requestedUrl)) return 0;
    this.prune();
    let record = this.records.get(id);
    if (!record) {
      if (this.records.size >= this.maximum) {
        const oldest = [...this.records.entries()].sort((a, b) => a[1].touched - b[1].touched)[0];
        if (oldest) this.records.delete(oldest[0]);
      }
      record = { requestedUrl, sequence: 0, touched: Date.now() };
      this.records.set(id, record);
    }
    // A child playlist/segment may inherit the trace. Only root reopens count.
    if (record.requestedUrl !== requestedUrl) return 0;
    record.touched = Date.now();
    record.sequence += 1;
    return record.sequence;
  }

  complete(id: string | null, sequence: number, resolvedUrl: string, status: number): void {
    if (!id) return;
    const record = this.records.get(id);
    if (
      !record ||
      !sequence ||
      sequence !== record.sequence ||
      status < 200 ||
      status >= 300 ||
      !isHttp(resolvedUrl)
    )
      return;
    record.resolvedUrl = resolvedUrl;
    record.completedSequence = sequence;
    record.touched = Date.now();
  }

  report(id: string): TraceReport {
    this.prune();
    const record = this.records.get(id);
    if (!record) return { status: "pending" };
    record.touched = Date.now();
    if (record.resolvedUrl && record.completedSequence) {
      return {
        status: "resolved",
        requestedUrl: record.requestedUrl,
        resolvedUrl: record.resolvedUrl,
        sequence: record.completedSequence
      };
    }
    return { status: "pending" };
  }
}
