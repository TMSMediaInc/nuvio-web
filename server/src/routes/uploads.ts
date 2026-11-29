// Resumable chunked uploads (tus-like, no library). The browser creates an
// upload, PATCHes fixed-size chunks with `Upload-Offset`, and completes it;
// the server then moves the file into the library and queues the conversion.
// Session required (global hook).
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { fail, ID_PATTERN, invalid, parseTimestamp } from "../lib/apiErrors.js";
import { Library, videoDto } from "../lib/library.js";
import { ingestFile, looksLikeVideo, sanitizeFileName } from "../lib/processing.js";
import { UploadBusy, UploadStore, UploadTooLarge, type UploadState } from "../lib/uploads.js";

export const UPLOAD_CONTENT_TYPE = "application/offset+octet-stream";
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

const createSchema = z.object({
  name: z.string().min(1).max(512),
  size: z.number().int().positive(),
  type: z.string().max(200).optional().default(""),
  lastModified: z.number().int().positive().optional().nullable(),
  collectionId: z.string().regex(ID_PATTERN).optional().nullable()
});

const completeSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  recordedAt: z.union([z.number(), z.string()]).optional().nullable(),
  collectionId: z.string().regex(ID_PATTERN).optional().nullable()
});

declare module "fastify" {
  interface FastifyInstance {
    uploads: UploadStore;
  }
}

export async function registerUploads(app: FastifyInstance) {
  const { config } = app;
  const library = new Library(app.db);
  const store = new UploadStore(config.uploadsPath);
  const chunkSize = config.UPLOAD_CHUNK_BYTES;
  app.decorate("uploads", store);

  // Raw chunk bodies are handed to the handler as the request stream; nothing
  // is buffered in memory.
  app.addContentTypeParser(UPLOAD_CONTENT_TYPE, (_request, payload, done) => {
    done(null, payload);
  });

  void store.cleanup().catch((error) => app.log.warn({ err: error }, "upload cleanup failed"));
  const timer = setInterval(() => {
    void store
      .cleanup()
      .then((removed) => {
        if (removed) app.log.info({ removed }, "removed stale uploads");
      })
      .catch((error) => app.log.warn({ err: error }, "upload cleanup failed"));
  }, CLEANUP_INTERVAL_MS);
  timer.unref();
  app.addHook("onClose", async () => clearInterval(timer));

  const statusOf = (upload: UploadState) =>
    upload.status === "complete" ? "complete" : store.isExpired(upload) ? "expired" : "uploading";

  app.post("/api/uploads", async (request, reply) => {
    const parsed = createSchema.safeParse(request.body ?? {});
    if (!parsed.success) return invalid(reply, parsed.error);
    const body = parsed.data;
    const name = sanitizeFileName(body.name);
    if (!looksLikeVideo(name, body.type)) {
      return fail(reply, 415, "unsupported_type", "Only video files can be uploaded");
    }
    if (body.size > config.UPLOAD_MAX_BYTES) {
      return fail(
        reply,
        413,
        "too_large",
        `Files are limited to ${config.UPLOAD_MAX_BYTES} bytes`,
        {
          maxBytes: config.UPLOAD_MAX_BYTES
        }
      );
    }
    if (body.collectionId && !library.getCollection(body.collectionId)) {
      return fail(reply, 404, "collection_not_found", "Unknown collection");
    }
    const upload = await store.create({
      name,
      size: body.size,
      type: body.type || "",
      lastModified: body.lastModified ?? null,
      collectionId: body.collectionId ?? null
    });
    return reply.code(201).send({
      uploadId: upload.id,
      chunkSize,
      offset: 0,
      expiresAt: upload.expiresAt
    });
  });

  app.get<{ Params: { id: string } }>("/api/uploads/:id", async (request, reply) => {
    const upload = await store.get(request.params.id);
    if (!upload) return fail(reply, 404, "not_found", "Unknown upload");
    return {
      uploadId: upload.id,
      name: upload.name,
      size: upload.size,
      offset: upload.offset,
      status: statusOf(upload),
      expiresAt: upload.expiresAt,
      videoId: upload.videoId
    };
  });

  app.patch<{ Params: { id: string } }>(
    "/api/uploads/:id",
    { bodyLimit: chunkSize + 1024 * 1024 },
    async (request, reply) => {
      const upload = await store.get(request.params.id);
      if (!upload) return fail(reply, 404, "not_found", "Unknown upload");
      if (upload.status === "complete") {
        return fail(reply, 409, "already_complete", "This upload has already been completed");
      }
      if (store.isExpired(upload)) return fail(reply, 410, "expired", "This upload has expired");
      const contentType = String(request.headers["content-type"] || "")
        .split(";")[0]
        .trim();
      if (contentType !== UPLOAD_CONTENT_TYPE) {
        return fail(reply, 415, "unsupported_media_type", `Chunks must be ${UPLOAD_CONTENT_TYPE}`);
      }
      const offsetHeader = request.headers["upload-offset"];
      const offset = Number(Array.isArray(offsetHeader) ? offsetHeader[0] : offsetHeader);
      if (!Number.isInteger(offset) || offset < 0) {
        return fail(reply, 400, "missing_offset", "Upload-Offset header is required");
      }
      if (offset !== upload.offset) {
        return fail(
          reply,
          409,
          "offset_mismatch",
          "Upload-Offset does not match the stored offset",
          {
            offset: upload.offset
          }
        );
      }
      const declared = Number(request.headers["content-length"]);
      if (Number.isFinite(declared) && declared > chunkSize) {
        return fail(reply, 413, "chunk_too_large", `Chunks are limited to ${chunkSize} bytes`, {
          chunkSize
        });
      }
      if (Number.isFinite(declared) && offset + declared > upload.size) {
        return fail(reply, 400, "exceeds_size", "Chunk would exceed the declared file size", {
          offset: upload.offset,
          size: upload.size
        });
      }
      const body = request.body as NodeJS.ReadableStream;
      try {
        const next = await store.append(upload, offset, body, chunkSize);
        reply.header("Upload-Offset", String(next));
        return reply.code(204).send();
      } catch (error) {
        if (error instanceof UploadTooLarge) {
          return fail(reply, 400, "exceeds_size", error.message, {
            offset: upload.offset,
            size: upload.size
          });
        }
        if (error instanceof UploadBusy) {
          return fail(reply, 409, "busy", error.message, { offset: upload.offset });
        }
        throw error;
      }
    }
  );

  app.post<{ Params: { id: string } }>("/api/uploads/:id/complete", async (request, reply) => {
    const upload = await store.get(request.params.id);
    if (!upload) return fail(reply, 404, "not_found", "Unknown upload");
    if (upload.status === "complete") {
      return fail(reply, 409, "already_complete", "This upload has already been completed");
    }
    if (store.isBusy(upload.id)) {
      return fail(reply, 409, "busy", "A chunk is still being written", { offset: upload.offset });
    }
    if (upload.offset !== upload.size) {
      return fail(reply, 409, "incomplete", "The upload has not received every byte yet", {
        offset: upload.offset,
        size: upload.size
      });
    }
    const parsed = completeSchema.safeParse(request.body ?? {});
    if (!parsed.success) return invalid(reply, parsed.error);
    const body = parsed.data;
    const recordedAt = parseTimestamp(body.recordedAt);
    if (recordedAt === undefined && body.recordedAt != null) {
      return fail(reply, 400, "invalid_request", "recordedAt must be epoch ms or an ISO date");
    }
    const collectionId = body.collectionId ?? upload.collectionId ?? null;
    if (collectionId && !library.getCollection(collectionId)) {
      return fail(reply, 404, "collection_not_found", "Unknown collection");
    }
    const video = await ingestFile(
      { config, library },
      {
        sourcePath: store.dataPath(upload.id),
        originalName: upload.name,
        declaredMime: upload.type,
        title: body.title,
        recordedAt: recordedAt ?? null,
        clientModifiedAt: upload.lastModified,
        mode: "move",
        collectionId
      }
    );
    await store.markComplete(upload.id, video.id);
    app.jobs.enqueue(video.id, "convert");
    return reply.code(201).send({
      video: videoDto(video, library.collectionsForVideo(video.id), app.jobs.progressFor(video.id))
    });
  });

  app.delete<{ Params: { id: string } }>("/api/uploads/:id", async (request, reply) => {
    const upload = await store.get(request.params.id);
    if (!upload) return fail(reply, 404, "not_found", "Unknown upload");
    if (store.isBusy(upload.id)) {
      return fail(reply, 409, "busy", "A chunk is still being written");
    }
    await store.remove(upload.id);
    return reply.code(204).send();
  });
}
