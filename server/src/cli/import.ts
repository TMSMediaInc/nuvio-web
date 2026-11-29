// Imports video files into the library from the command line (the browser
// upload screen uses the same pipeline through the job queue). Copies the
// original into VIDEO_STORAGE_PATH, reads the metadata with ffprobe, makes a
// thumbnail, and converts to a web MP4 unless the original already plays in
// browsers.
//
//   npm run import -- (dev)  |  docker compose exec app node server/dist/cli/import.js (prod)
//   [--collection "Summer 2024"] [--title "Beach"] [--no-convert] <file...>
import { loadDotEnv } from "../lib/dotenv.js";
loadDotEnv();
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../config.js";
import { openDatabase } from "../db.js";
import { Library } from "../lib/library.js";
import { ingestFile, processVideo } from "../lib/processing.js";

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
const ctx = { config, library };

const collection = collectionTitle
  ? (library.findCollectionByTitle(collectionTitle) ??
    library.upsertCollection({ title: collectionTitle }))
  : null;

for (const file of files) {
  const source = path.resolve(file);
  const stat = await fs.promises.stat(source);
  console.log(`copying ${path.basename(source)}`);
  const video = await ingestFile(ctx, {
    sourcePath: source,
    originalName: path.basename(source),
    title,
    clientModifiedAt: Math.trunc(stat.mtimeMs),
    mode: "copy",
    collectionId: collection?.id ?? null
  });
  const id = video.id;
  let lastShown = -1;
  try {
    await processVideo(ctx, id, {
      convert,
      log: (message) => console.log(`[${id}] ${message}`),
      onProgress: (percent) => {
        const step = Math.floor(percent / 10) * 10;
        if (step !== lastShown && step > 0 && step < 100) {
          lastShown = step;
          process.stdout.write(`[${id}] ${step}%\n`);
        }
      }
    });
    console.log(`[${id}] ready${collection ? ` in "${collection.title}"` : ""}`);
  } catch (error) {
    library.updateVideo(id, { status: "failed", error: String((error as Error).message || error) });
    console.error(`[${id}] failed:`, (error as Error).message || error);
  }
}
db.close();
