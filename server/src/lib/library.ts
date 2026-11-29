// Home-video library: videos, collections and their Stremio add-on mapping.
import type { Db } from "../db.js";

export interface VideoRow {
  id: string;
  title: string;
  description: string;
  recorded_at: number | null;
  created_at: number;
  updated_at: number;
  duration_ms: number | null;
  width: number | null;
  height: number | null;
  original_path: string;
  original_size: number;
  original_mime: string;
  original_name: string;
  original_codec: string | null;
  converted_path: string | null;
  converted_size: number | null;
  thumb_path: string | null;
  status: VideoStatus;
  error: string | null;
  client_modified_at: number | null;
}

export type VideoStatus = "processing" | "ready" | "failed";

export interface CollectionRow {
  id: string;
  title: string;
  description: string;
  cover_video_id: string | null;
  sort_order: number;
  created_at: number;
  updated_at: number;
}

export const ADDON_ID = "tv.nuvio.homevideos";
export const ID_PREFIX = "hv:";
export const CATALOG_ALL = "hv-all";
export const CATALOG_ALBUM_PREFIX = "hv-album-";
export const PAGE_SIZE = 50;

export interface VideoFilter {
  /** A collection id, "none" for videos in no collection, or null for all. */
  collectionId?: string | null;
  search?: string;
  status?: VideoStatus | "all";
}

export interface ListVideosOptions extends VideoFilter {
  skip?: number;
  limit?: number;
  /** Legacy switch: equivalent to status "all". */
  includeProcessing?: boolean;
}

export function newId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

export class Library {
  constructor(private readonly db: Db) {}

  private videoFilter({ collectionId = null, search = "", status = "ready" }: VideoFilter): {
    join: string;
    where: string;
    params: unknown[];
    byPosition: boolean;
  } {
    const where: string[] = [];
    const params: unknown[] = [];
    let join = "";
    let byPosition = false;
    if (collectionId === "none") {
      join = "LEFT JOIN collection_videos cv ON cv.video_id = v.id";
      where.push("cv.video_id IS NULL");
    } else if (collectionId) {
      join = "JOIN collection_videos cv ON cv.video_id = v.id AND cv.collection_id = ?";
      params.push(collectionId);
      byPosition = true;
    }
    if (status !== "all") {
      where.push("v.status = ?");
      params.push(status);
    }
    if (search) {
      where.push("(v.title LIKE ? OR v.description LIKE ?)");
      params.push(`%${search}%`, `%${search}%`);
    }
    return {
      join,
      where: where.length ? `WHERE ${where.join(" AND ")}` : "",
      params,
      byPosition
    };
  }

  /**
   * Videos newest-recorded first (collection order when a collection is
   * given). The add-on calls this with the defaults and only ever sees ready
   * videos; the library API passes `status`.
   */
  listVideos(options: ListVideosOptions = {}): VideoRow[] {
    const {
      skip = 0,
      limit = PAGE_SIZE,
      includeProcessing = false,
      status = includeProcessing ? "all" : "ready"
    } = options;
    const filter = this.videoFilter({ ...options, status });
    const order = filter.byPosition
      ? "ORDER BY cv.position ASC, COALESCE(v.recorded_at, v.created_at) DESC"
      : "ORDER BY COALESCE(v.recorded_at, v.created_at) DESC, v.created_at DESC";
    const sql = `SELECT v.* FROM videos v ${filter.join} ${filter.where} ${order} LIMIT ? OFFSET ?`;
    return this.db.prepare(sql).all(...filter.params, limit, skip) as VideoRow[];
  }

  countVideosWhere(options: VideoFilter = {}): number {
    const filter = this.videoFilter({ status: "ready", ...options });
    const sql = `SELECT COUNT(*) AS n FROM videos v ${filter.join} ${filter.where}`;
    return Number((this.db.prepare(sql).get(...filter.params) as { n: number }).n);
  }

  countVideosByStatus(): Record<VideoStatus, number> & { total: number } {
    const rows = this.db
      .prepare("SELECT status, COUNT(*) AS n FROM videos GROUP BY status")
      .all() as Array<{ status: VideoStatus; n: number }>;
    const out = { total: 0, ready: 0, processing: 0, failed: 0 };
    for (const row of rows) {
      if (row.status in out) out[row.status] = Number(row.n);
      out.total += Number(row.n);
    }
    return out;
  }

  storageBytes(): { originalsBytes: number; convertedBytes: number } {
    const row = this.db
      .prepare(
        "SELECT COALESCE(SUM(original_size), 0) AS o, COALESCE(SUM(converted_size), 0) AS c FROM videos"
      )
      .get() as { o: number; c: number };
    return { originalsBytes: Number(row.o), convertedBytes: Number(row.c) };
  }

  getVideo(id: string): VideoRow | null {
    return (
      (this.db.prepare("SELECT * FROM videos WHERE id = ?").get(id) as VideoRow | undefined) ?? null
    );
  }

  listCollections(): CollectionRow[] {
    return this.db
      .prepare("SELECT * FROM collections ORDER BY sort_order ASC, created_at DESC")
      .all() as CollectionRow[];
  }

  getCollection(id: string): CollectionRow | null {
    return (
      (this.db.prepare("SELECT * FROM collections WHERE id = ?").get(id) as
        CollectionRow | undefined) ?? null
    );
  }

  collectionsForVideo(videoId: string): CollectionRow[] {
    return this.db
      .prepare(
        "SELECT c.* FROM collections c JOIN collection_videos cv ON cv.collection_id = c.id WHERE cv.video_id = ? ORDER BY c.sort_order ASC"
      )
      .all(videoId) as CollectionRow[];
  }

  countVideos(collectionId: string | null = null): number {
    if (collectionId) {
      return Number(
        (
          this.db
            .prepare(
              "SELECT COUNT(*) AS n FROM collection_videos cv JOIN videos v ON v.id = cv.video_id WHERE cv.collection_id = ? AND v.status = 'ready'"
            )
            .get(collectionId) as { n: number }
        ).n
      );
    }
    return Number(
      (
        this.db.prepare("SELECT COUNT(*) AS n FROM videos WHERE status = 'ready'").get() as {
          n: number;
        }
      ).n
    );
  }

  /** Videos per collection (every status), for the collection list. */
  collectionVideoCounts(): Map<string, number> {
    const rows = this.db
      .prepare("SELECT collection_id, COUNT(*) AS n FROM collection_videos GROUP BY collection_id")
      .all() as Array<{ collection_id: string; n: number }>;
    return new Map(rows.map((row) => [row.collection_id, Number(row.n)]));
  }

  insertVideo(
    row: Omit<VideoRow, "created_at" | "updated_at" | "client_modified_at"> &
      Partial<Pick<VideoRow, "created_at" | "updated_at" | "client_modified_at">>
  ): VideoRow {
    const now = Date.now();
    const full: VideoRow = {
      ...row,
      created_at: row.created_at ?? now,
      updated_at: row.updated_at ?? now,
      client_modified_at: row.client_modified_at ?? null
    };
    this.db
      .prepare(
        `INSERT INTO videos (id, title, description, recorded_at, created_at, updated_at, duration_ms, width, height,
          original_path, original_size, original_mime, original_name, original_codec, converted_path, converted_size, thumb_path, status, error, client_modified_at)
         VALUES (@id, @title, @description, @recorded_at, @created_at, @updated_at, @duration_ms, @width, @height,
          @original_path, @original_size, @original_mime, @original_name, @original_codec, @converted_path, @converted_size, @thumb_path, @status, @error, @client_modified_at)`
      )
      .run(full);
    return full;
  }

  updateVideo(id: string, patch: Partial<VideoRow>): VideoRow | null {
    const current = this.getVideo(id);
    if (!current) return null;
    const next = { ...current, ...patch, id, updated_at: Date.now() };
    this.db
      .prepare(
        `UPDATE videos SET title=@title, description=@description, recorded_at=@recorded_at, updated_at=@updated_at, duration_ms=@duration_ms,
          width=@width, height=@height, original_path=@original_path, original_size=@original_size, original_mime=@original_mime,
          original_name=@original_name, original_codec=@original_codec, converted_path=@converted_path, converted_size=@converted_size,
          thumb_path=@thumb_path, status=@status, error=@error, client_modified_at=@client_modified_at WHERE id=@id`
      )
      .run(next);
    return next;
  }

  deleteVideo(id: string): boolean {
    return this.db.transaction(() => {
      this.db.prepare("DELETE FROM collection_videos WHERE video_id = ?").run(id);
      this.db.prepare("DELETE FROM jobs WHERE video_id = ?").run(id);
      this.db
        .prepare("UPDATE collections SET cover_video_id = NULL WHERE cover_video_id = ?")
        .run(id);
      return this.db.prepare("DELETE FROM videos WHERE id = ?").run(id).changes > 0;
    })();
  }

  upsertCollection(row: Partial<CollectionRow> & { title: string; id?: string }): CollectionRow {
    const now = Date.now();
    const existing = row.id ? this.getCollection(row.id) : null;
    const full: CollectionRow = {
      id: row.id ?? newId(),
      title: row.title,
      description: row.description ?? existing?.description ?? "",
      cover_video_id: row.cover_video_id ?? existing?.cover_video_id ?? null,
      sort_order: row.sort_order ?? existing?.sort_order ?? 0,
      created_at: existing?.created_at ?? now,
      updated_at: now
    };
    this.db
      .prepare(
        `INSERT INTO collections (id, title, description, cover_video_id, sort_order, created_at, updated_at)
         VALUES (@id, @title, @description, @cover_video_id, @sort_order, @created_at, @updated_at)
         ON CONFLICT(id) DO UPDATE SET title=excluded.title, description=excluded.description, cover_video_id=excluded.cover_video_id,
           sort_order=excluded.sort_order, updated_at=excluded.updated_at`
      )
      .run(full);
    return full;
  }

  /** Partial update; `cover_video_id: null` clears the cover (unlike upsertCollection). */
  updateCollection(
    id: string,
    patch: Partial<Pick<CollectionRow, "title" | "description" | "cover_video_id" | "sort_order">>
  ): CollectionRow | null {
    const current = this.getCollection(id);
    if (!current) return null;
    const next: CollectionRow = { ...current, ...patch, id, updated_at: Date.now() };
    this.db
      .prepare(
        "UPDATE collections SET title=@title, description=@description, cover_video_id=@cover_video_id, sort_order=@sort_order, updated_at=@updated_at WHERE id=@id"
      )
      .run(next);
    return next;
  }

  findCollectionByTitle(title: string): CollectionRow | null {
    return (
      (this.db.prepare("SELECT * FROM collections WHERE lower(title) = lower(?)").get(title) as
        CollectionRow | undefined) ?? null
    );
  }

  deleteCollection(id: string): boolean {
    return this.db.transaction(() => {
      this.db.prepare("DELETE FROM collection_videos WHERE collection_id = ?").run(id);
      return this.db.prepare("DELETE FROM collections WHERE id = ?").run(id).changes > 0;
    })();
  }

  /** Sets sort_order from the given id order; collections not listed keep theirs after the listed ones. */
  reorderCollections(ids: string[]): void {
    const update = this.db.prepare(
      "UPDATE collections SET sort_order = ?, updated_at = ? WHERE id = ?"
    );
    const now = Date.now();
    this.db.transaction(() => {
      const listed = new Set<string>();
      ids.forEach((id, index) => {
        listed.add(id);
        update.run(index, now, id);
      });
      let next = ids.length;
      for (const collection of this.listCollections()) {
        if (!listed.has(collection.id)) update.run(next++, now, collection.id);
      }
    })();
  }

  isInCollection(collectionId: string, videoId: string): boolean {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM collection_videos WHERE collection_id = ? AND video_id = ?")
        .get(collectionId, videoId)
    );
  }

  /** Thumbnail source for a collection: its cover video, else the newest ready video with a thumb. */
  coverVideoFor(collection: CollectionRow): VideoRow | null {
    if (collection.cover_video_id) {
      const cover = this.getVideo(collection.cover_video_id);
      if (cover?.thumb_path) return cover;
    }
    return (
      (this.db
        .prepare(
          `SELECT v.* FROM videos v JOIN collection_videos cv ON cv.video_id = v.id
           WHERE cv.collection_id = ? AND v.status = 'ready' AND v.thumb_path IS NOT NULL
           ORDER BY COALESCE(v.recorded_at, v.created_at) DESC, v.created_at DESC LIMIT 1`
        )
        .get(collection.id) as VideoRow | undefined) ?? null
    );
  }

  addToCollection(collectionId: string, videoId: string, position: number | null = null): void {
    const nextPosition =
      position ??
      Number(
        (
          this.db
            .prepare(
              "SELECT COALESCE(MAX(position), -1) + 1 AS p FROM collection_videos WHERE collection_id = ?"
            )
            .get(collectionId) as { p: number }
        ).p
      );
    this.db
      .prepare(
        "INSERT INTO collection_videos (collection_id, video_id, position) VALUES (?, ?, ?) ON CONFLICT(collection_id, video_id) DO UPDATE SET position = excluded.position"
      )
      .run(collectionId, videoId, nextPosition);
  }

  removeFromCollection(collectionId: string, videoId: string): boolean {
    return (
      this.db
        .prepare("DELETE FROM collection_videos WHERE collection_id = ? AND video_id = ?")
        .run(collectionId, videoId).changes > 0
    );
  }
}

// ---- Stremio mapping -------------------------------------------------------

export function videoMetaId(video: VideoRow): string {
  return `${ID_PREFIX}${video.id}`;
}

export function parseVideoMetaId(value: string): string | null {
  const text = String(value || "");
  if (!text.startsWith(ID_PREFIX)) return null;
  const id = text.slice(ID_PREFIX.length).split(":")[0];
  return /^[A-Za-z0-9_-]{4,64}$/.test(id) ? id : null;
}

export function formatRuntime(durationMs: number | null): string | undefined {
  if (!durationMs || durationMs <= 0) return undefined;
  // Stremio convention: "N min" (the client parses the leading number as minutes).
  const totalMinutes = Math.max(1, Math.round(durationMs / 60000));
  return `${totalMinutes} min`;
}

export function formatBytes(bytes: number | null | undefined): string {
  const value = Number(bytes || 0);
  if (value <= 0) return "";
  const units = ["B", "KB", "MB", "GB"];
  let index = 0;
  let amount = value;
  while (amount >= 1024 && index < units.length - 1) {
    amount /= 1024;
    index += 1;
  }
  return `${amount.toFixed(index >= 2 ? 1 : 0)} ${units[index]}`;
}

export function recordedYear(video: VideoRow): string | undefined {
  const at = video.recorded_at ?? video.created_at;
  return at ? String(new Date(at).getUTCFullYear()) : undefined;
}

export function recordedDateLabel(video: VideoRow): string {
  const at = video.recorded_at ?? video.created_at;
  return at ? new Date(at).toISOString().slice(0, 10) : "";
}

// ---- Library API DTOs ------------------------------------------------------

export interface VideoDto {
  id: string;
  metaId: string;
  title: string;
  description: string;
  recordedAt: number | null;
  createdAt: number;
  updatedAt: number;
  durationMs: number | null;
  width: number | null;
  height: number | null;
  status: VideoStatus;
  progress: number | null;
  error: string | null;
  original: { name: string; size: number; mime: string; codec: string | null };
  converted: { size: number } | null;
  thumbUrl: string;
  playUrl: string | null;
  downloadUrl: string;
  collections: Array<{ id: string; title: string }>;
}

export function videoDto(
  video: VideoRow,
  collections: CollectionRow[],
  progress: number | null = null
): VideoDto {
  return {
    id: video.id,
    metaId: videoMetaId(video),
    title: video.title,
    description: video.description,
    recordedAt: video.recorded_at,
    createdAt: video.created_at,
    updatedAt: video.updated_at,
    durationMs: video.duration_ms,
    width: video.width,
    height: video.height,
    status: video.status,
    progress: video.status === "processing" ? Math.max(0, Math.min(100, progress ?? 0)) : null,
    error: video.error,
    original: {
      name: video.original_name,
      size: video.original_size,
      mime: video.original_mime,
      codec: video.original_codec
    },
    converted: video.converted_path ? { size: video.converted_size ?? 0 } : null,
    thumbUrl: `/media/${video.id}/poster`,
    playUrl: video.status === "ready" ? `/media/${video.id}/play.mp4` : null,
    downloadUrl: `/media/${video.id}/original?download=1`,
    collections: collections.map((collection) => ({ id: collection.id, title: collection.title }))
  };
}

export interface CollectionDto {
  id: string;
  title: string;
  description: string;
  coverVideoId: string | null;
  coverUrl: string;
  videoCount: number;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export function collectionDto(collection: CollectionRow, videoCount: number): CollectionDto {
  return {
    id: collection.id,
    title: collection.title,
    description: collection.description,
    coverVideoId: collection.cover_video_id,
    coverUrl: `/media/collections/${collection.id}/cover`,
    videoCount,
    sortOrder: collection.sort_order,
    createdAt: collection.created_at,
    updatedAt: collection.updated_at
  };
}
