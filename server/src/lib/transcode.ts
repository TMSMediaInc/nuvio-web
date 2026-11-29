import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function run(command: string, args: string[], { timeoutMs = 0 } = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + String(chunk)).slice(-4000);
    });
    const timer = timeoutMs ? setTimeout(() => child.kill("SIGKILL"), timeoutMs) : null;
    child.on("error", reject);
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `${path.basename(command)} exited with ${code}: ${stderr.trim().split("\n").slice(-3).join(" | ")}`
          )
        );
    });
  });
}

// Browser-friendly copy: H.264 (level 4.1, yuv420p) + AAC in an MP4 with the
// index at the front so playback starts before the download finishes.
export async function convertToWebMp4(
  ffmpegPath: string,
  input: string,
  output: string,
  { hwaccel = "" } = {}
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
  await run(ffmpegPath, args);
}

export async function makeThumbnail(
  ffmpegPath: string,
  input: string,
  output: string,
  atSeconds: number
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
    { timeoutMs: 60_000 }
  );
}
