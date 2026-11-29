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
  status: "processing" | "ready" | "failed";
  error: string | null;
}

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

export function newId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

export class Library {
  constructor(private readonly db: Db) {}

  listVideos(
    {
      collectionId = null,
      search = "",
      skip = 0,
      limit = PAGE_SIZE,
      includeProcessing = false
    } = {} as {
      collectionId?: string | null;
      search?: string;
      skip?: number;
      limit?: number;
      includeProcessing?: boolean;
    }
  ): VideoRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (!includeProcessing) {
      where.push("v.status = 'ready'");
    }
    if (search) {
      where.push("(v.title LIKE ? OR v.description LIKE ?)");
      params.push(`%${search}%`, `%${search}%`);
    }
    let join = "";
    let order = "ORDER BY COALESCE(v.recorded_at, v.created_at) DESC, v.created_at DESC";
    if (collectionId) {
      join = "JOIN collection_videos cv ON cv.video_id = v.id AND cv.collection_id = ?";
      params.unshift(collectionId);
      order = "ORDER BY cv.position ASC, COALESCE(v.recorded_at, v.created_at) DESC";
    }
    const sql = `SELECT v.* FROM videos v ${join} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ${order} LIMIT ? OFFSET ?`;
    return this.db.prepare(sql).all(...params, limit, skip) as VideoRow[];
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

  insertVideo(
    row: Omit<VideoRow, "created_at" | "updated_at"> &
      Partial<Pick<VideoRow, "created_at" | "updated_at">>
  ): VideoRow {
    const now = Date.now();
    const full: VideoRow = {
      ...row,
      created_at: row.created_at ?? now,
      updated_at: row.updated_at ?? now
    };
    this.db
      .prepare(
        `INSERT INTO videos (id, title, description, recorded_at, created_at, updated_at, duration_ms, width, height,
          original_path, original_size, original_mime, original_name, original_codec, converted_path, converted_size, thumb_path, status, error)
         VALUES (@id, @title, @description, @recorded_at, @created_at, @updated_at, @duration_ms, @width, @height,
          @original_path, @original_size, @original_mime, @original_name, @original_codec, @converted_path, @converted_size, @thumb_path, @status, @error)`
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
          thumb_path=@thumb_path, status=@status, error=@error WHERE id=@id`
      )
      .run(next);
    return next;
  }

  deleteVideo(id: string): boolean {
    return this.db.prepare("DELETE FROM videos WHERE id = ?").run(id).changes > 0;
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

  findCollectionByTitle(title: string): CollectionRow | null {
    return (
      (this.db.prepare("SELECT * FROM collections WHERE lower(title) = lower(?)").get(title) as
        CollectionRow | undefined) ?? null
    );
  }

  deleteCollection(id: string): boolean {
    return this.db.prepare("DELETE FROM collections WHERE id = ?").run(id).changes > 0;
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
