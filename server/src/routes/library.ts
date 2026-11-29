// Library management API for the upload/admin screen: overview, videos
// (list/edit/delete/reconvert), collections and membership, and the job list.
// JSON everywhere; session required (global hook); 4xx as {error, message}.
import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { fail, ID_PATTERN, invalid, parseTimestamp } from "../lib/apiErrors.js";
import { jobDto } from "../lib/jobs.js";
import {
  Library,
  collectionDto,
  videoDto,
  type CollectionRow,
  type VideoRow,
  type VideoStatus
} from "../lib/library.js";
import { removeVideoFiles } from "../lib/processing.js";

const STATUSES = new Set(["ready", "processing", "failed", "all"]);

const listQuerySchema = z.object({
  collection: z.string().max(64).optional(),
  status: z.string().max(16).optional(),
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional()
});

const videoPatchSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    description: z.string().max(2000).optional(),
    recordedAt: z.union([z.number(), z.string()]).optional().nullable()
  })
  .strict();

const collectionCreateSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional()
});

const collectionPatchSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    description: z.string().max(2000).optional(),
    coverVideoId: z.string().regex(ID_PATTERN).nullable().optional(),
    sortOrder: z.number().int().min(0).max(1_000_000).optional()
  })
  .strict();

const orderSchema = z.object({ ids: z.array(z.string().regex(ID_PATTERN)).max(1000) });
const membershipSchema = z.object({ position: z.number().int().min(0).optional().nullable() });

async function directoryBytes(dir: string): Promise<number> {
  let total = 0;
  let entries: fs.Dirent[] = [];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (_) {
    return 0;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const stat = await fs.promises.stat(path.join(dir, entry.name)).catch(() => null);
    if (stat) total += stat.size;
  }
  return total;
}

export async function registerLibraryApi(app: FastifyInstance) {
  const { config } = app;
  const library = new Library(app.db);
  const jobs = app.jobs;
  const storageRoot = path.resolve(config.videoStoragePath);

  const loadVideo = (id: string): VideoRow | null =>
    ID_PATTERN.test(id) ? library.getVideo(id) : null;
  const loadCollection = (id: string): CollectionRow | null =>
    ID_PATTERN.test(id) ? library.getCollection(id) : null;
  const toVideoDto = (video: VideoRow) =>
    videoDto(video, library.collectionsForVideo(video.id), jobs.progressFor(video.id));
  const toCollectionDto = (collection: CollectionRow, counts = library.collectionVideoCounts()) =>
    collectionDto(collection, counts.get(collection.id) ?? 0);
  const notFound = (reply: FastifyReply, what: string) =>
    fail(reply, 404, "not_found", `Unknown ${what}`);

  // ---- overview --------------------------------------------------------------

  app.get("/api/library/overview", async () => {
    const videos = library.countVideosByStatus();
    const { originalsBytes, convertedBytes } = library.storageBytes();
    await fs.promises.mkdir(storageRoot, { recursive: true }).catch(() => undefined);
    const [thumbsBytes, freeBytes] = await Promise.all([
      directoryBytes(path.join(storageRoot, "thumbs")),
      fs.promises
        .statfs(storageRoot)
        .then((stat) => Number(stat.bavail) * Number(stat.bsize))
        .catch(() => null)
    ]);
    return {
      videos: {
        total: videos.total,
        ready: videos.ready,
        processing: videos.processing,
        failed: videos.failed
      },
      collections: library.listCollections().length,
      storage: { originalsBytes, convertedBytes, thumbsBytes, freeBytes },
      jobs: jobs.counts()
    };
  });

  app.get("/api/library/jobs", async () => ({ jobs: jobs.list(50).map(jobDto) }));

  // ---- videos ----------------------------------------------------------------

  app.get("/api/library/videos", async (request, reply) => {
    const parsed = listQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) return invalid(reply, parsed.error);
    const query = parsed.data;
    const status = (query.status || "all") as VideoStatus | "all";
    if (!STATUSES.has(status)) {
      return fail(reply, 400, "invalid_request", "status must be ready, processing, failed or all");
    }
    let collectionId: string | null = null;
    if (query.collection && query.collection !== "all") {
      if (query.collection === "none") collectionId = "none";
      else if (ID_PATTERN.test(query.collection) && library.getCollection(query.collection)) {
        collectionId = query.collection;
      } else return notFound(reply, "collection");
    }
    const filter = { collectionId, status, search: (query.q || "").trim() };
    const videos = library.listVideos({
      ...filter,
      limit: query.limit ?? 60,
      skip: query.offset ?? 0
    });
    return { videos: videos.map(toVideoDto), total: library.countVideosWhere(filter) };
  });

  app.get<{ Params: { id: string } }>("/api/library/videos/:id", async (request, reply) => {
    const video = loadVideo(request.params.id);
    if (!video) return notFound(reply, "video");
    return toVideoDto(video);
  });

  app.patch<{ Params: { id: string } }>("/api/library/videos/:id", async (request, reply) => {
    const video = loadVideo(request.params.id);
    if (!video) return notFound(reply, "video");
    const parsed = videoPatchSchema.safeParse(request.body ?? {});
    if (!parsed.success) return invalid(reply, parsed.error);
    const body = parsed.data;
    const patch: Partial<VideoRow> = {};
    if (body.title !== undefined) patch.title = body.title;
    if (body.description !== undefined) patch.description = body.description;
    if (body.recordedAt !== undefined) {
      const recordedAt = parseTimestamp(body.recordedAt);
      if (recordedAt === undefined) {
        return fail(reply, 400, "invalid_request", "recordedAt must be epoch ms or an ISO date");
      }
      patch.recorded_at = recordedAt;
    }
    const updated = library.updateVideo(video.id, patch) ?? video;
    return toVideoDto(updated);
  });

  app.delete<{ Params: { id: string } }>("/api/library/videos/:id", async (request, reply) => {
    const video = loadVideo(request.params.id);
    if (!video) return notFound(reply, "video");
    await jobs.cancelForVideo(video.id);
    await removeVideoFiles(config, video);
    library.deleteVideo(video.id);
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>(
    "/api/library/videos/:id/reconvert",
    async (request, reply) => {
      const video = loadVideo(request.params.id);
      if (!video) return notFound(reply, "video");
      const active = jobs.activeFor(video.id);
      if (active?.status === "running") {
        return fail(reply, 409, "already_processing", "This video is being processed right now");
      }
      library.updateVideo(video.id, { status: "processing", error: null });
      const job = jobs.enqueue(video.id, "convert");
      return reply
        .code(202)
        .send({ job: jobDto(job), video: toVideoDto(library.getVideo(video.id)!) });
    }
  );

  // ---- collections -----------------------------------------------------------

  app.get("/api/library/collections", async () => {
    const counts = library.collectionVideoCounts();
    return {
      collections: library
        .listCollections()
        .map((collection) => toCollectionDto(collection, counts))
    };
  });

  app.post("/api/library/collections", async (request, reply) => {
    const parsed = collectionCreateSchema.safeParse(request.body ?? {});
    if (!parsed.success) return invalid(reply, parsed.error);
    const last = library.listCollections().at(-1);
    const collection = library.upsertCollection({
      title: parsed.data.title,
      description: parsed.data.description ?? "",
      sort_order: last ? last.sort_order + 1 : 0
    });
    return reply.code(201).send(toCollectionDto(collection));
  });

  // Registered before the `:id` routes so "order" is never read as an id.
  app.put("/api/library/collections/order", async (request, reply) => {
    const parsed = orderSchema.safeParse(request.body ?? {});
    if (!parsed.success) return invalid(reply, parsed.error);
    const known = new Set(library.listCollections().map((collection) => collection.id));
    const unknown = parsed.data.ids.find((id) => !known.has(id));
    if (unknown) return notFound(reply, "collection");
    library.reorderCollections(parsed.data.ids);
    return reply.code(204).send();
  });

  app.patch<{ Params: { id: string } }>("/api/library/collections/:id", async (request, reply) => {
    const collection = loadCollection(request.params.id);
    if (!collection) return notFound(reply, "collection");
    const parsed = collectionPatchSchema.safeParse(request.body ?? {});
    if (!parsed.success) return invalid(reply, parsed.error);
    const body = parsed.data;
    if (body.coverVideoId) {
      const cover = library.getVideo(body.coverVideoId);
      if (!cover) return notFound(reply, "video");
      if (!library.isInCollection(collection.id, cover.id)) {
        return fail(reply, 400, "invalid_request", "The cover video must be in the collection");
      }
    }
    const patch: Partial<CollectionRow> = {};
    if (body.title !== undefined) patch.title = body.title;
    if (body.description !== undefined) patch.description = body.description;
    if (body.coverVideoId !== undefined) patch.cover_video_id = body.coverVideoId;
    if (body.sortOrder !== undefined) patch.sort_order = body.sortOrder;
    const updated = library.updateCollection(collection.id, patch) ?? collection;
    return toCollectionDto(updated);
  });

  app.delete<{ Params: { id: string } }>("/api/library/collections/:id", async (request, reply) => {
    const collection = loadCollection(request.params.id);
    if (!collection) return notFound(reply, "collection");
    library.deleteCollection(collection.id);
    return reply.code(204).send();
  });

  app.put<{ Params: { id: string; videoId: string } }>(
    "/api/library/collections/:id/videos/:videoId",
    async (request, reply) => {
      const collection = loadCollection(request.params.id);
      if (!collection) return notFound(reply, "collection");
      const video = loadVideo(request.params.videoId);
      if (!video) return notFound(reply, "video");
      const parsed = membershipSchema.safeParse(request.body ?? {});
      if (!parsed.success) return invalid(reply, parsed.error);
      library.addToCollection(collection.id, video.id, parsed.data.position ?? null);
      return reply.code(204).send();
    }
  );

  app.delete<{ Params: { id: string; videoId: string } }>(
    "/api/library/collections/:id/videos/:videoId",
    async (request, reply) => {
      const collection = loadCollection(request.params.id);
      if (!collection) return notFound(reply, "collection");
      if (!ID_PATTERN.test(request.params.videoId)) return notFound(reply, "video");
      if (!library.removeFromCollection(collection.id, request.params.videoId)) {
        return notFound(reply, "video in this collection");
      }
      return reply.code(204).send();
    }
  );
}
