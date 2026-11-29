import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ProbeResult {
  durationMs: number | null;
  width: number | null;
  height: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  container: string | null;
  recordedAt: number | null;
  rotation: number;
}

// Metadata for a library file: duration, size, codecs and the recording date
// (QuickTime/iPhone `com.apple.quicktime.creationdate`, else `creation_time`).
export async function probeFile(ffprobePath: string, filePath: string): Promise<ProbeResult> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      ffprobePath,
      ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", filePath],
      { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }
    ));
  } catch (error) {
    // The raw message would echo the full command line (server paths included);
    // keep the last line of ffprobe's stderr instead.
    const stderr = String((error as { stderr?: string })?.stderr || "")
      .trim()
      .split("\n")
      .pop();
    throw new Error(
      `Couldn't read this file as a video${stderr ? ` (${stderr.replace(filePath, "file")})` : ""}`
    );
  }
  const data = JSON.parse(stdout) as {
    streams?: Array<Record<string, unknown>>;
    format?: Record<string, unknown> & { tags?: Record<string, string> };
  };
  const streams = data.streams || [];
  const video = streams.find((stream) => stream.codec_type === "video");
  const audio = streams.find((stream) => stream.codec_type === "audio");
  const format = data.format || {};
  const tags = { ...(format.tags || {}), ...((video?.tags as Record<string, string>) || {}) };
  const recorded =
    parseDate(tags["com.apple.quicktime.creationdate"]) ??
    parseDate(tags.creation_time) ??
    parseDate(tags.date);
  const sideData = (video?.side_data_list as Array<Record<string, unknown>>) || [];
  const rotation =
    Number(
      (video?.tags as Record<string, string>)?.rotate ??
        sideData.find((entry) => entry.rotation != null)?.rotation ??
        0
    ) || 0;
  return {
    durationMs: format.duration ? Math.round(Number(format.duration) * 1000) : null,
    width: video ? Number(video.width) || null : null,
    height: video ? Number(video.height) || null : null,
    videoCodec: video ? String(video.codec_name || "") || null : null,
    audioCodec: audio ? String(audio.codec_name || "") || null : null,
    container: String(format.format_name || "").split(",")[0] || null,
    recordedAt: recorded,
    rotation
  };
}

function parseDate(value: unknown): number | null {
  if (!value) return null;
  const parsed = new Date(String(value)).getTime();
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function isBrowserPlayable(probe: ProbeResult): boolean {
  const container = String(probe.container || "");
  const video = String(probe.videoCodec || "");
  const audio = String(probe.audioCodec || "");
  const mp4 =
    ["mov", "mp4", "m4a", "3gp", "3g2", "mj2"].includes(container) || container.startsWith("mov");
  return (
    mp4 &&
    ["h264", "vp9", "av1"].includes(video) &&
    (!audio || ["aac", "mp3", "opus", "flac"].includes(audio))
  );
}
