// Serves the library files: converted MP4 (play), originals (download),
// poster/backdrop thumbnails. Range requests for seeking; session required
// (global hook).
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ID_PATTERN } from "../lib/apiErrors.js";
import { Library, type VideoRow } from "../lib/library.js";

const MIME_BY_EXT: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".webm": "video/webm",
  ".avi": "video/x-msvideo",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp"
};

function resolveWithin(root: string, relative: string): string | null {
  const resolved = path.resolve(root, relative);
  return resolved === root || resolved.startsWith(root + path.sep) ? resolved : null;
}

export async function sendFile(
  request: FastifyRequest,
  reply: FastifyReply,
  filePath: string,
  {
    mime,
    download = null,
    cacheSeconds = 0
  }: { mime?: string; download?: string | null; cacheSeconds?: number }
) {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(filePath);
  } catch (_) {
    return reply.code(404).send({ error: "not_found" });
  }
  if (!stat.isFile()) return reply.code(404).send({ error: "not_found" });

  const contentType =
    mime || MIME_BY_EXT[path.extname(filePath).toLowerCase()] || "application/octet-stream";
  const etag = `"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
  reply.header("Accept-Ranges", "bytes");
  reply.header("ETag", etag);
  reply.header("Last-Modified", stat.mtime.toUTCString());
  reply.header(
    "Cache-Control",
    cacheSeconds ? `private, max-age=${cacheSeconds}` : "private, no-cache"
  );
  reply.header("Content-Type", contentType);
  if (download) {
    reply.header(
      "Content-Disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent(download)}`
    );
  }
  if (request.headers["if-none-match"] === etag) {
    return reply.code(304).send();
  }

  const rangeHeader = String(request.headers.range || "");
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
  let start = 0;
  let end = stat.size - 1;
  if (match && (match[1] || match[2])) {
    if (match[1]) {
      start = Number(match[1]);
      end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
    } else {
      start = Math.max(0, stat.size - Number(match[2]));
    }
    if (!Number.isFinite(start) || start > end || start >= stat.size) {
      reply.header("Content-Range", `bytes */${stat.size}`);
      return reply.code(416).send();
    }
    reply.code(206);
    reply.header("Content-Range", `bytes ${start}-${end}/${stat.size}`);
  }
  reply.header("Content-Length", end - start + 1);
  if (request.method === "HEAD") {
    return reply.send();
  }
  const stream = fs.createReadStream(filePath, { start, end });
  reply.hijack();
  reply.raw.writeHead(reply.statusCode, reply.getHeaders() as Record<string, string | number>);
  try {
    await pipeline(stream, reply.raw);
  } catch (_) {
    stream.destroy();
    reply.raw.destroy();
  }
}

export async function registerMedia(app: FastifyInstance) {
  const library = new Library(app.db);
  const root = path.resolve(app.config.videoStoragePath);

  const load = (id: string): VideoRow | null => (ID_PATTERN.test(id) ? library.getVideo(id) : null);

  // Collection artwork: the cover video's thumbnail, else the newest ready
  // video's, else the app icon. Static segment, so it never collides with
  // /media/:id/poster.
  app.get<{ Params: { id: string } }>("/media/collections/:id/cover", async (request, reply) => {
    const collection = ID_PATTERN.test(request.params.id)
      ? library.getCollection(request.params.id)
      : null;
    const cover = collection ? library.coverVideoFor(collection) : null;
    const filePath = cover?.thumb_path ? resolveWithin(root, cover.thumb_path) : null;
    if (!filePath) return reply.redirect("/icons/icon-512.png", 302);
    return sendFile(request, reply, filePath, { cacheSeconds: 3600 });
  });

  app.route<{ Params: { id: string } }>({
    method: ["GET", "HEAD"],
    url: "/media/:id/play.mp4",
    handler: async (request, reply) => {
      const video = load(request.params.id);
      // A ready video without a converted copy is one whose original already
      // plays in browsers (H.264/AAC in MP4/MOV), so serve that as MP4.
      const relative =
        video?.converted_path ||
        (video?.status === "ready" || video?.original_mime === "video/mp4"
          ? video?.original_path
          : null);
      const filePath = relative ? resolveWithin(root, relative) : null;
      if (!video || !filePath) return reply.code(404).send({ error: "not_found" });
      return sendFile(request, reply, filePath, { mime: "video/mp4" });
    }
  });

  app.route<{ Params: { id: string } }>({
    method: ["GET", "HEAD"],
    url: "/media/:id/original",
    handler: async (request, reply) => {
      const video = load(request.params.id);
      const filePath = video ? resolveWithin(root, video.original_path) : null;
      if (!video || !filePath) return reply.code(404).send({ error: "not_found" });
      const query = request.query as Record<string, string>;
      return sendFile(request, reply, filePath, {
        mime: video.original_mime,
        download:
          query.download != null
            ? video.original_name || `${video.id}${path.extname(filePath)}`
            : null
      });
    }
  });

  for (const kind of ["poster", "backdrop"] as const) {
    app.get<{ Params: { id: string } }>(`/media/:id/${kind}`, async (request, reply) => {
      const video = load(request.params.id);
      const filePath = video?.thumb_path ? resolveWithin(root, video.thumb_path) : null;
      if (!video || !filePath) {
        return reply.redirect("/icons/icon-512.png", 302);
      }
      reply.header("Access-Control-Allow-Origin", app.config.PUBLIC_URL);
      return sendFile(request, reply, filePath, { cacheSeconds: 86400 });
    });
  }
}
