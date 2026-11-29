import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface RunOptions {
  timeoutMs?: number;
  /** Aborting kills ffmpeg (SIGTERM, then SIGKILL after 3 s). */
  signal?: AbortSignal;
  /** Receives each line ffmpeg writes to stdout (`-progress pipe:1`). */
  onStdoutLine?: (line: string) => void;
}

export class AbortedError extends Error {
  constructor(message = "aborted") {
    super(message);
    this.name = "AbortedError";
  }
}

function run(
  command: string,
  args: string[],
  { timeoutMs = 0, signal, onStdoutLine }: RunOptions = {}
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AbortedError());
      return;
    }
    const child = spawn(command, args, {
      stdio: ["ignore", onStdoutLine ? "pipe" : "ignore", "pipe"],
      windowsHide: true
    });
    let stderr = "";
    let aborted = false;
    child.stderr?.on("data", (chunk) => {
      stderr = (stderr + String(chunk)).slice(-4000);
    });
    if (onStdoutLine && child.stdout) {
      let pending = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        pending += chunk;
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? "";
        for (const line of lines) {
          if (line) onStdoutLine(line);
        }
      });
    }
    const kill = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      const hard = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 3000);
      hard.unref();
    };
    const onAbort = () => {
      aborted = true;
      kill();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = timeoutMs ? setTimeout(() => child.kill("SIGKILL"), timeoutMs) : null;
    child.on("error", (error) => {
      signal?.removeEventListener("abort", onAbort);
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      if (timer) clearTimeout(timer);
      if (aborted) reject(new AbortedError());
      else if (code === 0) resolve();
      else
        reject(
          new Error(
            `${path.basename(command)} exited with ${code}: ${stderr.trim().split("\n").slice(-3).join(" | ")}`
          )
        );
    });
  });
}

export interface ConvertOptions {
  hwaccel?: string;
  /** Source duration, used to turn ffmpeg's out_time into a percentage. */
  durationMs?: number | null;
  /** Called with 0–100 as ffmpeg advances (at most a few times a second). */
  onProgress?: (percent: number) => void;
  signal?: AbortSignal;
}

// Browser-friendly copy: H.264 (level 4.1, yuv420p) + AAC in an MP4 with the
// index at the front so playback starts before the download finishes.
export async function convertToWebMp4(
  ffmpegPath: string,
  input: string,
  output: string,
  { hwaccel = "", durationMs = null, onProgress, signal }: ConvertOptions = {}
) {
  await fs.promises.mkdir(path.dirname(output), { recursive: true });
  const videoArgs =
    hwaccel === "videotoolbox"
      ? ["-c:v", "h264_videotoolbox", "-b:v", "6M", "-profile:v", "high"]
      : hwaccel === "vaapi"
        ? ["-c:v", "h264_vaapi", "-qp", "23"]
        : [
            "-c:v",
            "libx264",
            "-preset",
            "medium",
            "-crf",
            "21",
            "-profile:v",
            "high",
            "-level",
            "4.1"
          ];
  const args = [
    "-y",
    "-v",
    "error",
    "-nostats",
    "-progress",
    "pipe:1",
    ...(hwaccel === "vaapi" ? ["-vaapi_device", "/dev/dri/renderD128"] : []),
    "-i",
    input,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    ...videoArgs,
    "-pix_fmt",
    "yuv420p",
    "-vf",
    hwaccel === "vaapi"
      ? "format=nv12,hwupload,scale_vaapi=w=-2:h='min(1080,ih)'"
      : "scale=-2:'min(1080,ih)'",
    "-c:a",
    "aac",
    "-ac",
    "2",
    "-b:a",
    "160k",
    "-movflags",
    "+faststart",
    "-map_metadata",
    "0",
    "-f",
    "mp4",
    output
  ];
  let last = -1;
  const report = (percent: number) => {
    const clamped = Math.max(0, Math.min(100, Math.round(percent)));
    if (clamped !== last) {
      last = clamped;
      onProgress?.(clamped);
    }
  };
  try {
    await run(ffmpegPath, args, {
      signal,
      onStdoutLine: onProgress
        ? (line) => {
            const eq = line.indexOf("=");
            if (eq < 0) return;
            const key = line.slice(0, eq);
            const value = line.slice(eq + 1).trim();
            // out_time_us and out_time_ms are both microseconds.
            if ((key === "out_time_us" || key === "out_time_ms") && durationMs) {
              const outMs = Number(value) / 1000;
              if (Number.isFinite(outMs)) report(Math.min(99, (outMs / durationMs) * 100));
            } else if (key === "progress" && value === "end") {
              report(100);
            }
          }
        : undefined
    });
    report(100);
  } catch (error) {
    await fs.promises.rm(output, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function makeThumbnail(
  ffmpegPath: string,
  input: string,
  output: string,
  atSeconds: number,
  { signal }: { signal?: AbortSignal } = {}
) {
  await fs.promises.mkdir(path.dirname(output), { recursive: true });
  await run(
    ffmpegPath,
    [
      "-y",
      "-v",
      "error",
      "-ss",
      String(Math.max(0, atSeconds)),
      "-i",
      input,
      "-frames:v",
      "1",
      "-vf",
      "scale=-2:'min(720,ih)'",
      "-q:v",
      "3",
      output
    ],
    { timeoutMs: 60_000, signal }
  );
}
