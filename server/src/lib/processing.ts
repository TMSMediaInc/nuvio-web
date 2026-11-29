// Shared ingest pipeline: file → library row → probe + thumbnail + (optional)
// web conversion. Used by the background job worker (uploads, reconvert) and
// by scripts/import.ts, which runs it synchronously.
import fs from "node:fs";
import path from "node:path";
import type { Config } from "../config.js";
import { isBrowserPlayable, probeFile } from "./ffprobe.js";
import { Library, newId, type VideoRow } from "./library.js";
import { convertToWebMp4, makeThumbnail } from "./transcode.js";

export const MIME_BY_EXT: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".qt": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".webm": "video/webm",
  ".avi": "video/x-msvideo",
  ".wmv": "video/x-ms-wmv",
  ".flv": "video/x-flv",
  ".mts": "video/mp2t",
  ".m2ts": "video/mp2t",
  ".ts": "video/mp2t",
  ".mpg": "video/mpeg",
  ".mpeg": "video/mpeg",
  ".3gp": "video/3gpp",
  ".3g2": "video/3gpp2",
  ".mxf": "application/mxf",
  ".ogv": "video/ogg"
};

export function mimeForName(name: string, declared = ""): string {
  const byExt = MIME_BY_EXT[path.extname(name).toLowerCase()];
  if (byExt) return byExt;
  return /^video\//i.test(declared) ? declared.toLowerCase() : "application/octet-stream";
}

/** Accepts files with a known video extension or a video/* content type. */
export function looksLikeVideo(name: string, declared = ""): boolean {
  const ext = path.extname(name).toLowerCase();
  return Boolean(MIME_BY_EXT[ext]) || /^video\//i.test(declared);
}

/** Keeps a client-supplied file name safe to store and echo back. */
export function sanitizeFileName(name: string): string {
  const base = path.basename(String(name || "").replace(/\\/g, "/"));
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return (cleaned || "video").slice(0, 255);
}

export function storagePaths(id: string, ext: string) {
  const safeExt = /^\.[a-z0-9]{1,8}$/i.test(ext) ? ext.toLowerCase() : "";
  return {
    originalRelative: path.join("originals", `${id}${safeExt}`),
    convertedRelative: path.join("web", `${id}.mp4`),
    thumbRelative: path.join("thumbs", `${id}.jpg`)
  };
}

export function resolveWithin(root: string, relative: string): string | null {
  const resolved = path.resolve(root, relative);
  return resolved === root || resolved.startsWith(root + path.sep) ? resolved : null;
}

export interface ProcessingContext {
  config: Config;
  library: Library;
}

export interface IngestOptions {
  /** Absolute path of the file to bring into the library. */
  sourcePath: string;
  /** Name shown to users and used for downloads. */
  originalName: string;
  declaredMime?: string;
  title?: string;
  description?: string;
  /** Explicit recording date; otherwise the probe fills it in. */
  recordedAt?: number | null;
  /** Browser `File.lastModified` (or the source file's mtime); the probe's fallback. */
  clientModifiedAt?: number | null;
  /** `move` renames (falls back to copy+unlink across devices); `copy` keeps the source. */
  mode: "move" | "copy";
  collectionId?: string | null;
}

/** Puts the file under `originals/` and inserts the `processing` row. */
export async function ingestFile(
  ctx: ProcessingContext,
  options: IngestOptions
): Promise<VideoRow> {
  const root = path.resolve(ctx.config.videoStoragePath);
  const id = newId();
  const name = sanitizeFileName(options.originalName);
  const ext = path.extname(name).toLowerCase();
  const { originalRelative } = storagePaths(id, ext);
  const originalPath = path.join(root, originalRelative);
  await fs.promises.mkdir(path.dirname(originalPath), { recursive: true });
  if (options.mode === "move") {
    try {
      await fs.promises.rename(options.sourcePath, originalPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      await fs.promises.copyFile(options.sourcePath, originalPath);
      await fs.promises.unlink(options.sourcePath);
    }
  } else {
    await fs.promises.copyFile(options.sourcePath, originalPath);
  }
  const stat = await fs.promises.stat(originalPath);
  const title = (options.title || "").trim() || path.basename(name, ext) || "Untitled";
  const video = ctx.library.insertVideo({
    id,
    title: title.slice(0, 200),
    description: (options.description || "").slice(0, 2000),
    recorded_at: options.recordedAt ?? null,
    duration_ms: null,
    width: null,
    height: null,
    original_path: originalRelative,
    original_size: stat.size,
    original_mime: mimeForName(name, options.declaredMime),
    original_name: name,
    original_codec: null,
    converted_path: null,
    converted_size: null,
    thumb_path: null,
    status: "processing",
    error: null,
    client_modified_at: options.clientModifiedAt ?? null
  });
  if (options.collectionId) ctx.library.addToCollection(options.collectionId, id);
  return video;
}

export interface ProcessOptions {
  onProgress?: (percent: number) => void;
  signal?: AbortSignal;
  log?: (message: string) => void;
  /** Skip the H.264 conversion even when the original is not browser playable. */
  convert?: boolean;
}

/**
 * Probe, thumbnail, and convert unless the original already plays in
 * browsers. Marks the video `ready` on success; throws on failure (the caller
 * records the error).
 */
export async function processVideo(
  ctx: ProcessingContext,
  videoId: string,
  { onProgress, signal, log, convert = true }: ProcessOptions = {}
): Promise<VideoRow> {
  const { config, library } = ctx;
  const root = path.resolve(config.videoStoragePath);
  const video = library.getVideo(videoId);
  if (!video) throw new Error("video not found");
  const originalPath = resolveWithin(root, video.original_path);
  if (!originalPath) throw new Error("invalid original path");
  const { convertedRelative, thumbRelative } = storagePaths(video.id, "");

  onProgress?.(0);
  const probe = await probeFile(config.FFPROBE_PATH, originalPath);
  const recordedAt =
    video.recorded_at ?? probe.recordedAt ?? video.client_modified_at ?? Date.now();
  library.updateVideo(video.id, {
    recorded_at: recordedAt,
    duration_ms: probe.durationMs,
    width: probe.width,
    height: probe.height,
    original_codec:
      [probe.container, probe.videoCodec, probe.audioCodec].filter(Boolean).join("/") || null,
    status: "processing",
    error: null
  });

  const thumbAt = Math.min(10, Math.max(0.5, ((probe.durationMs || 0) / 1000) * 0.1));
  await makeThumbnail(config.FFMPEG_PATH, originalPath, path.join(root, thumbRelative), thumbAt, {
    signal
  });
  library.updateVideo(video.id, { thumb_path: thumbRelative });
  onProgress?.(5);

  const convertedPath = path.join(root, convertedRelative);
  if (isBrowserPlayable(probe) || !convert) {
    log?.(
      isBrowserPlayable(probe)
        ? `original already plays in browsers (${probe.container}/${probe.videoCodec}/${probe.audioCodec})`
        : "conversion skipped"
    );
    await fs.promises.rm(convertedPath, { force: true }).catch(() => undefined);
    onProgress?.(100);
    return library.updateVideo(video.id, {
      converted_path: null,
      converted_size: null,
      status: "ready",
      error: null
    }) as VideoRow;
  }

  log?.(`converting to web MP4 (${probe.videoCodec}/${probe.audioCodec} → h264/aac)`);
  await convertToWebMp4(config.FFMPEG_PATH, originalPath, convertedPath, {
    hwaccel: config.FFMPEG_HWACCEL,
    durationMs: probe.durationMs,
    signal,
    onProgress: (percent) => onProgress?.(5 + percent * 0.95)
  });
  const convertedStat = await fs.promises.stat(convertedPath);
  onProgress?.(100);
  return library.updateVideo(video.id, {
    converted_path: convertedRelative,
    converted_size: convertedStat.size,
    status: "ready",
    error: null
  }) as VideoRow;
}

/** Removes every file that belongs to a video (original, converted copy, thumbnail). */
export async function removeVideoFiles(config: Config, video: VideoRow): Promise<void> {
  const root = path.resolve(config.videoStoragePath);
  const { convertedRelative, thumbRelative } = storagePaths(video.id, "");
  const candidates = [
    video.original_path,
    video.converted_path,
    video.thumb_path,
    convertedRelative,
    thumbRelative
  ];
  for (const relative of candidates) {
    const absolute = relative ? resolveWithin(root, relative) : null;
    if (absolute) await fs.promises.rm(absolute, { force: true }).catch(() => undefined);
  }
}
