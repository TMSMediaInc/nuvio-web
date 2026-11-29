// ffmpeg process management for the stream relay: a shared slot counter for
// every encoder process (remux + HLS transcode), HLS sessions that write to
// DATA_PATH/relay-cache/<sessionId>, a reaper for idle / overlong sessions,
// and the in-memory redirect-trace store the client polls.
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { formatFfmpegHeaders } from "./relayProbe.js";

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
  "-reconnect_delay_max",
  "5"
];

function inputArgs(url: string, headers: Record<string, string>): string[] {
  const args = ["-hide_banner", "-nostdin", "-loglevel", "error", ...HEADER_INPUT_OPTIONS];
  const block = formatFfmpegHeaders(headers);
  if (block) args.push("-headers", block);
  args.push("-i", url);
  return args;
}

export interface HwAccel {
  /** Extra args placed before -i (device init). */
  pre: string[];
  /** Video encoder + its options, replacing libx264. */
  video: string[];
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
        ]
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
        ]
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
        ]
      };
    case "vaapi":
      return {
        pre: ["-vaapi_device", process.env.FFMPEG_VAAPI_DEVICE || "/dev/dri/renderD128"],
        video: [
          "-vf",
          "format=nv12,hwupload",
          "-c:v",
          "h264_vaapi",
          "-qp",
          "23",
          "-maxrate",
          "8M",
          "-bufsize",
          "16M"
        ]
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
        ]
      };
  }
}

export interface RemuxArgsOptions {
  url: string;
  headers: Record<string, string>;
}

/** Matroska → fragmented MP4 with stream copy (first video + first audio). */
export function remuxArgs({ url, headers }: RemuxArgsOptions): string[] {
  return [
    ...inputArgs(url, headers),
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-c",
    "copy",
    "-strict",
    "experimental",
    "-movflags",
    "frag_keyframe+empty_moov+default_base_moof+faststart",
    "-f",
    "mp4",
    "pipe:1"
  ];
}

export interface HlsArgsOptions {
  url: string;
  headers: Record<string, string>;
  dir: string;
  /** Source audio codec; aac is copied, anything else is encoded to AAC. */
  audioCodec: string | null;
  hwaccel?: string;
}

export function hlsArgs({ url, headers, dir, audioCodec, hwaccel }: HlsArgsOptions): string[] {
  const hw = hwAccelArgs(hwaccel);
  const audio =
    audioCodec === "aac" ? ["-c:a", "copy"] : ["-c:a", "aac", "-ac", "2", "-b:a", "192k"];
  return [
    ...hw.pre,
    ...inputArgs(url, headers),
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    ...hw.video,
    ...audio,
    "-sn",
    "-dn",
    "-f",
    "hls",
    "-hls_time",
    "4",
    "-hls_list_size",
    "0",
    "-hls_playlist_type",
    "event",
    "-hls_flags",
    "independent_segments+temp_file",
    "-hls_segment_type",
    "mpegts",
    "-hls_segment_filename",
    path.join(dir, "seg%05d.ts"),
    path.join(dir, "index.m3u8")
  ];
}

export interface SpawnedFfmpeg {
  child: ChildProcess;
  /** Last ~4 KiB of stderr, for failure logs. */
  stderrTail(): string;
  /** Resolves with the exit code (or null when signalled). */
  exit: Promise<number | null>;
  kill(): void;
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
  const kill = () => {
    if (killed) return;
    killed = true;
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      const hard = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 3000);
      hard.unref();
    }
  };
  return { child, stderrTail: () => tail, exit, kill };
}

// ---------------------------------------------------------------------------
// HLS sessions

export type HlsSessionState = "created" | "starting" | "running" | "ended" | "failed";

export interface HlsSession {
  id: string;
  sourceUrl: string;
  headers: Record<string, string>;
  audioCodec: string | null;
  dir: string;
  createdAt: number;
  startedAt: number | null;
  lastAccess: number;
  state: HlsSessionState;
  process: SpawnedFfmpeg | null;
  release: (() => void) | null;
  error: string | null;
}

export interface HlsSessionManagerOptions {
  ffmpegPath: string;
  cacheDir: string;
  slots: ProcessSlots;
  idleTimeoutMs: number;
  maxDurationMs: number;
  hwaccel?: string;
  logger?: RelayLogger;
  /** Sessions never started are dropped after this long (default 10 min). */
  pendingTtlMs?: number;
  reaperIntervalMs?: number;
}

const SESSION_ID = /^[0-9a-f]{32}$/;
const SEGMENT_NAME = /^seg\d{1,8}\.ts$/;

export function isSessionId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID.test(value);
}

/** Only the files ffmpeg writes may be served; `..`, slashes and others are rejected. */
export function isServableFile(name: string): boolean {
  return name === "index.m3u8" || SEGMENT_NAME.test(name);
}

export class HlsSessionManager {
  private readonly sessions = new Map<string, HlsSession>();
  private readonly logger: RelayLogger;
  private timer: NodeJS.Timeout | null = null;
  private readonly pendingTtlMs: number;

  constructor(private readonly options: HlsSessionManagerOptions) {
    this.logger = options.logger ?? noopLogger;
    this.pendingTtlMs = options.pendingTtlMs ?? 10 * 60 * 1000;
  }

  /** Wipes stale cache from previous runs and starts the reaper. */
  async start(): Promise<void> {
    await fsp.rm(this.options.cacheDir, { recursive: true, force: true }).catch(() => null);
    await fsp.mkdir(this.options.cacheDir, { recursive: true });
    const interval = this.options.reaperIntervalMs ?? 5000;
    this.timer = setInterval(() => this.reap(), interval);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await Promise.all([...this.sessions.keys()].map((id) => this.destroy(id)));
  }

  get size(): number {
    return this.sessions.size;
  }

  create(
    sourceUrl: string,
    headers: Record<string, string>,
    audioCodec: string | null
  ): HlsSession {
    const id = crypto.randomBytes(16).toString("hex");
    const now = Date.now();
    const session: HlsSession = {
      id,
      sourceUrl,
      headers,
      audioCodec,
      dir: path.join(this.options.cacheDir, id),
      createdAt: now,
      startedAt: null,
      lastAccess: now,
      state: "created",
      process: null,
      release: null,
      error: null
    };
    this.sessions.set(id, session);
    return session;
  }

  get(id: string): HlsSession | null {
    return this.sessions.get(id) ?? null;
  }

  touch(session: HlsSession): void {
    session.lastAccess = Date.now();
  }

  /** Starts ffmpeg for a created session. Throws RelayBusyError when no slot is free. */
  async ensureStarted(session: HlsSession): Promise<void> {
    if (session.state !== "created") return;
    const release = this.options.slots.acquire();
    session.state = "starting";
    session.release = release;
    session.startedAt = Date.now();
    try {
      await fsp.mkdir(session.dir, { recursive: true });
    } catch (error) {
      release();
      session.state = "failed";
      session.error = "cache directory could not be created";
      throw error;
    }
    const args = hlsArgs({
      url: session.sourceUrl,
      headers: session.headers,
      dir: session.dir,
      audioCodec: session.audioCodec,
      hwaccel: this.options.hwaccel
    });
    const proc = spawnFfmpeg(this.options.ffmpegPath, args, "ignore");
    session.process = proc;
    session.state = "running";
    this.logger.info(
      { sessionId: session.id, hwaccel: this.options.hwaccel || "software" },
      "relay hls transcode started"
    );
    proc.exit.then((code) => {
      release();
      session.release = null;
      if (session.state === "ended" || session.state === "failed") return;
      if (code === 0) {
        session.state = "ended";
        this.logger.info({ sessionId: session.id }, "relay hls transcode finished");
      } else {
        session.state = "failed";
        session.error = `ffmpeg exited with ${code}`;
        this.logger.error(
          { sessionId: session.id, code, stderr: proc.stderrTail() },
          "relay hls transcode failed"
        );
      }
    });
  }

  /** Waits for ffmpeg to write the first playlist (or fail). */
  async waitForPlaylist(session: HlsSession, timeoutMs = 15_000): Promise<boolean> {
    const file = path.join(session.dir, "index.m3u8");
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (fs.existsSync(file)) return true;
      if (session.state === "failed") return false;
      if (session.state === "ended") return fs.existsSync(file);
      await new Promise((resolve) => setTimeout(resolve, 150));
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
    if (session.state === "running" || session.state === "starting") session.state = "ended";
    session.process?.kill();
    session.release?.();
    session.release = null;
    await fsp.rm(session.dir, { recursive: true, force: true }).catch(() => null);
  }

  reap(now = Date.now()): void {
    for (const session of this.sessions.values()) {
      const idle = now - session.lastAccess;
      const running = session.state === "running" || session.state === "starting";
      if (session.state === "created" && now - session.createdAt > this.pendingTtlMs) {
        void this.destroy(session.id);
      } else if (idle > this.options.idleTimeoutMs) {
        this.logger.info(
          { sessionId: session.id, state: session.state },
          "relay hls session idle, removing"
        );
        void this.destroy(session.id);
      } else if (
        running &&
        session.startedAt &&
        now - session.startedAt > this.options.maxDurationMs
      ) {
        this.logger.warn(
          { sessionId: session.id },
          "relay hls session exceeded max duration, removing"
        );
        void this.destroy(session.id);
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
