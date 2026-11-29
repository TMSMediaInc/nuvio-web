// Stremio-protocol add-on for the home-video library. Pinned as a built-in
// add-on in the web app (web.env.js) and handed to TVs through the tv_addons
// sync table. One catalog per collection plus an "all videos" catalog with
// search.
import type { FastifyInstance } from "fastify";
import {
  ADDON_ID,
  CATALOG_ALBUM_PREFIX,
  CATALOG_ALL,
  Library,
  PAGE_SIZE,
  formatBytes,
  formatRuntime,
  parseVideoMetaId,
  recordedDateLabel,
  recordedYear,
  videoMetaId,
  type CollectionRow,
  type VideoRow
} from "../lib/library.js";

function parseExtra(segment: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!segment) return out;
  for (const [key, value] of new URLSearchParams(segment)) {
    out[key] = value;
  }
  return out;
}

export async function registerAddon(app: FastifyInstance) {
  const library = new Library(app.db);
  const publicUrl = app.config.PUBLIC_URL;
  const mediaUrl = (video: VideoRow, kind: "poster" | "backdrop" | "play" | "original") =>
    `${publicUrl}/media/${video.id}/${kind}${kind === "play" ? ".mp4" : ""}`;

  const toCatalogMeta = (video: VideoRow) => ({
    id: videoMetaId(video),
    type: "movie",
    name: video.title,
    poster: mediaUrl(video, "poster"),
    posterShape: "landscape",
    background: mediaUrl(video, "backdrop"),
    description: video.description || recordedDateLabel(video),
    releaseInfo: recordedYear(video),
    runtime: formatRuntime(video.duration_ms)
  });

  const toFullMeta = (video: VideoRow, collections: CollectionRow[]) => ({
    ...toCatalogMeta(video),
    genres: collections.map((collection) => collection.title),
    released: new Date(video.recorded_at ?? video.created_at).toISOString(),
    logo: null,
    videos: [],
    behaviorHints: { defaultVideoId: videoMetaId(video), hasScheduledVideos: false }
  });

  const toStreams = (video: VideoRow) => {
    const streams: Record<string, unknown>[] = [];
    if (video.converted_path) {
      streams.push({
        name: "Home Videos",
        title: `Web · H.264 · ${formatBytes(video.converted_size)}`.replace(/ · $/, ""),
        url: mediaUrl(video, "play"),
        behaviorHints: {
          filename: `${video.id}.mp4`,
          videoSize: video.converted_size ?? undefined,
          bingeGroup: "hv-web"
        }
      });
    }
    streams.push({
      name: "Home Videos",
      title: `Original · ${video.original_name || video.original_mime} · ${formatBytes(video.original_size)}`,
      url: mediaUrl(video, "original"),
      behaviorHints: {
        filename: video.original_name || `${video.id}-original`,
        videoSize: video.original_size,
        bingeGroup: "hv-original"
      }
    });
    return streams;
  };

  const json = (reply: { header: (k: string, v: string) => unknown }, maxAge = 30) => {
    reply.header("Cache-Control", `private, max-age=${maxAge}`);
    reply.header("Access-Control-Allow-Origin", publicUrl);
  };

  app.get("/addon/manifest.json", async (_request, reply) => {
    json(reply);
    const collections = library.listCollections();
    return {
      id: ADDON_ID,
      version: "1.0.0",
      name: "Home Videos",
      description: "Your family videos, served by Nuvio Web.",
      logo: `${publicUrl}/icons/icon-192.png`,
      types: ["movie"],
      idPrefixes: ["hv:"],
      resources: [
        "catalog",
        { name: "meta", types: ["movie"], idPrefixes: ["hv:"] },
        { name: "stream", types: ["movie"], idPrefixes: ["hv:"] }
      ],
      catalogs: [
        ...collections.map((collection) => ({
          type: "movie",
          id: `${CATALOG_ALBUM_PREFIX}${collection.id}`,
          name: collection.title,
          pageSize: PAGE_SIZE,
          extra: [{ name: "skip", isRequired: false }]
        })),
        {
          type: "movie",
          id: CATALOG_ALL,
          name: "All Home Videos",
          pageSize: PAGE_SIZE,
          extra: [
            { name: "skip", isRequired: false },
            { name: "search", isRequired: false }
          ]
        }
      ],
      behaviorHints: { configurable: false, configurationRequired: false }
    };
  });

  app.get<{ Params: { type: string; id: string; extra?: string } }>(
    "/addon/catalog/:type/:id.json",
    async (request, reply) => {
      return catalog(request.params.type, request.params.id, {}, reply);
    }
  );
  app.get<{ Params: { type: string; id: string; extra: string } }>(
    "/addon/catalog/:type/:id/:extra.json",
    async (request, reply) => {
      return catalog(
        request.params.type,
        request.params.id,
        parseExtra(request.params.extra),
        reply
      );
    }
  );

  async function catalog(
    type: string,
    id: string,
    extra: Record<string, string>,
    reply: Parameters<typeof json>[0] & { code: (n: number) => unknown }
  ) {
    json(reply);
    if (type !== "movie") return { metas: [] };
    const skip = Math.max(0, Number(extra.skip || 0) || 0);
    const search = String(extra.search || "").trim();
    let collectionId: string | null = null;
    if (id.startsWith(CATALOG_ALBUM_PREFIX)) {
      collectionId = id.slice(CATALOG_ALBUM_PREFIX.length);
      if (!library.getCollection(collectionId)) return { metas: [] };
    } else if (id !== CATALOG_ALL) {
      return { metas: [] };
    }
    const videos = library.listVideos({ collectionId, search, skip, limit: PAGE_SIZE });
    return { metas: videos.map(toCatalogMeta) };
  }

  app.get<{ Params: { type: string; id: string } }>(
    "/addon/meta/:type/:id.json",
    async (request, reply) => {
      json(reply);
      const videoId = parseVideoMetaId(request.params.id);
      const video = videoId ? library.getVideo(videoId) : null;
      if (!video || video.status !== "ready") {
        return reply.code(404).send({ meta: null });
      }
      return { meta: toFullMeta(video, library.collectionsForVideo(video.id)) };
    }
  );

  app.get<{ Params: { type: string; id: string } }>(
    "/addon/stream/:type/:id.json",
    async (request, reply) => {
      json(reply, 0);
      const videoId = parseVideoMetaId(request.params.id);
      const video = videoId ? library.getVideo(videoId) : null;
      if (!video || video.status !== "ready") {
        return { streams: [] };
      }
      return { streams: toStreams(video) };
    }
  );
}
