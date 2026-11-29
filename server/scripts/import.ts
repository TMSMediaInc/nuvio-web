// Imports video files into the library from the command line (Phase 3 adds
// browser uploads). Copies the original into VIDEO_STORAGE_PATH, reads the
// metadata with ffprobe, makes a thumbnail, and converts to a web MP4 unless
// the original already plays in browsers.
//
//   npm run import -- [--collection "Summer 2024"] [--title "Beach"] [--no-convert] <file...>
import { loadDotEnv } from "../src/lib/dotenv.js";
loadDotEnv();
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { Library, newId } from "../src/lib/library.js";
import { isBrowserPlayable, probeFile } from "../src/lib/ffprobe.js";
import { convertToWebMp4, makeThumbnail } from "../src/lib/transcode.js";

const MIME_BY_EXT: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".webm": "video/webm",
  ".avi": "video/x-msvideo",
  ".mts": "video/mp2t",
  ".m2ts": "video/mp2t",
  ".3gp": "video/3gpp"
};

const args = process.argv.slice(2);
const files: string[] = [];
let collectionTitle = "";
let title = "";
let convert = true;
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--collection") collectionTitle = args[++i] || "";
  else if (arg === "--title") title = args[++i] || "";
  else if (arg === "--no-convert") convert = false;
  else files.push(arg);
}
if (!files.length) {
  console.error(
    'Usage: npm run import -- [--collection "Name"] [--title "Title"] [--no-convert] <file...>'
  );
  process.exit(1);
}

const config = loadConfig();
const db = openDatabase(config.dbPath);
const library = new Library(db);
const storageRoot = path.resolve(config.videoStoragePath);
const hwaccel = process.env.FFMPEG_HWACCEL || "";

const collection = collectionTitle
  ? (library.findCollectionByTitle(collectionTitle) ??
    library.upsertCollection({ title: collectionTitle }))
  : null;

for (const file of files) {
  const source = path.resolve(file);
  const id = newId();
  const ext = path.extname(source).toLowerCase();
  const originalRelative = path.join("originals", `${id}${ext}`);
  const convertedRelative = path.join("web", `${id}.mp4`);
  const thumbRelative = path.join("thumbs", `${id}.jpg`);
  const originalPath = path.join(storageRoot, originalRelative);
  await fs.promises.mkdir(path.dirname(originalPath), { recursive: true });
  console.log(`[${id}] copying ${path.basename(source)}`);
  await fs.promises.copyFile(source, originalPath);
  const stat = await fs.promises.stat(originalPath);
  const probe = await probeFile(config.FFPROBE_PATH, originalPath);
  const playable = isBrowserPlayable(probe);

  library.insertVideo({
    id,
    title: title || path.basename(source, ext),
    description: "",
    recorded_at: probe.recordedAt ?? Math.trunc(stat.mtimeMs),
    duration_ms: probe.durationMs,
    width: probe.width,
    height: probe.height,
    original_path: originalRelative,
    original_size: stat.size,
    original_mime: MIME_BY_EXT[ext] || "application/octet-stream",
    original_name: path.basename(source),
    original_codec: [probe.container, probe.videoCodec, probe.audioCodec].filter(Boolean).join("/"),
    converted_path: null,
    converted_size: null,
    thumb_path: null,
    status: "processing",
    error: null
  });
  if (collection) library.addToCollection(collection.id, id);

  try {
    const thumbAt = Math.min(10, Math.max(0.5, ((probe.durationMs || 0) / 1000) * 0.1));
    await makeThumbnail(
      config.FFMPEG_PATH,
      originalPath,
      path.join(storageRoot, thumbRelative),
      thumbAt
    );
    library.updateVideo(id, { thumb_path: thumbRelative });
    if (playable && (!convert || true)) {
      console.log(
        `[${id}] original already plays in browsers (${probe.container}/${probe.videoCodec}/${probe.audioCodec})`
      );
      library.updateVideo(id, { status: "ready" });
    } else if (convert) {
      console.log(
        `[${id}] converting to web MP4 (${probe.videoCodec}/${probe.audioCodec} → h264/aac)…`
      );
      const convertedPath = path.join(storageRoot, convertedRelative);
      await convertToWebMp4(config.FFMPEG_PATH, originalPath, convertedPath, { hwaccel });
      const convertedStat = await fs.promises.stat(convertedPath);
      library.updateVideo(id, {
        converted_path: convertedRelative,
        converted_size: convertedStat.size,
        status: "ready"
      });
    } else {
      library.updateVideo(id, { status: "ready" });
    }
    console.log(`[${id}] ready${collection ? ` in "${collection.title}"` : ""}`);
  } catch (error) {
    library.updateVideo(id, { status: "failed", error: String((error as Error).message || error) });
    console.error(`[${id}] failed:`, (error as Error).message || error);
  }
}
db.close();
