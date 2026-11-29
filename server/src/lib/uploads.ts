// Resumable upload sessions on disk: `DATA_PATH/uploads/<id>/data` holds the
// bytes received so far (the file size *is* the offset, so a crash mid-chunk
// loses nothing but that chunk) and `meta.json` the client's description.
import fs from "node:fs";
import path from "node:path";
import { newId } from "./library.js";

export const UPLOAD_TTL_MS = 48 * 60 * 60 * 1000;

export interface UploadMeta {
  id: string;
  name: string;
  size: number;
  type: string;
  lastModified: number | null;
  collectionId: string | null;
  createdAt: number;
  expiresAt: number;
  status: "uploading" | "complete";
  /** Set once the upload became a library video. */
  videoId: string | null;
}

export interface UploadState extends UploadMeta {
  offset: number;
}

const ID_PATTERN = /^[A-Za-z0-9]{8,32}$/;

export class UploadStore {
  /** Ids with a chunk currently being written; a second PATCH is refused. */
  private readonly busy = new Set<string>();

  constructor(private readonly root: string) {}

  dirFor(id: string): string {
    return path.join(this.root, id);
  }

  dataPath(id: string): string {
    return path.join(this.dirFor(id), "data");
  }

  private metaPath(id: string): string {
    return path.join(this.dirFor(id), "meta.json");
  }

  static isValidId(id: string): boolean {
    return ID_PATTERN.test(id);
  }

  async create(
    input: Pick<UploadMeta, "name" | "size" | "type" | "lastModified" | "collectionId">
  ): Promise<UploadState> {
    const now = Date.now();
    const meta: UploadMeta = {
      id: newId(),
      name: input.name,
      size: input.size,
      type: input.type,
      lastModified: input.lastModified,
      collectionId: input.collectionId,
      createdAt: now,
      expiresAt: now + UPLOAD_TTL_MS,
      status: "uploading",
      videoId: null
    };
    await fs.promises.mkdir(this.dirFor(meta.id), { recursive: true });
    await fs.promises.writeFile(this.dataPath(meta.id), "");
    await this.writeMeta(meta);
    return { ...meta, offset: 0 };
  }

  async get(id: string): Promise<UploadState | null> {
    if (!UploadStore.isValidId(id)) return null;
    let meta: UploadMeta;
    try {
      meta = JSON.parse(await fs.promises.readFile(this.metaPath(id), "utf8")) as UploadMeta;
    } catch (_) {
      return null;
    }
    let offset = meta.size;
    if (meta.status === "uploading") {
      try {
        offset = (await fs.promises.stat(this.dataPath(id))).size;
      } catch (_) {
        offset = 0;
      }
    }
    return { ...meta, offset };
  }

  isExpired(upload: UploadMeta, now = Date.now()): boolean {
    return upload.status === "uploading" && upload.expiresAt <= now;
  }

  /** True while a chunk is being appended to this upload. */
  isBusy(id: string): boolean {
    return this.busy.has(id);
  }

  /**
   * Appends `body` at `offset`. Resolves with the new offset; rejects with
   * `UploadTooLarge` once the file would grow past `size`, in which case the
   * partial chunk is truncated away so the client can resume from `offset`.
   */
  async append(
    upload: UploadState,
    offset: number,
    body: NodeJS.ReadableStream,
    maxChunk: number
  ): Promise<number> {
    if (this.busy.has(upload.id)) throw new UploadBusy();
    this.busy.add(upload.id);
    const dataPath = this.dataPath(upload.id);
    let written = 0;
    try {
      const remaining = upload.size - offset;
      const limit = Math.min(maxChunk, remaining);
      await new Promise<void>((resolve, reject) => {
        const out = fs.createWriteStream(dataPath, { flags: "r+", start: offset });
        let failed = false;
        const fail = (error: Error) => {
          if (failed) return;
          failed = true;
          out.destroy();
          reject(error);
        };
        body.on("data", (chunk: Buffer) => {
          written += chunk.length;
          if (written > limit) {
            fail(new UploadTooLarge());
            return;
          }
          if (!out.write(chunk)) {
            body.pause();
            out.once("drain", () => body.resume());
          }
        });
        body.on("error", fail);
        body.on("end", () => out.end());
        out.on("error", fail);
        out.on("finish", () => resolve());
      });
      return offset + written;
    } catch (error) {
      // Drop whatever landed past the agreed offset so the next PATCH is clean.
      await fs.promises.truncate(dataPath, offset).catch(() => undefined);
      throw error;
    } finally {
      this.busy.delete(upload.id);
    }
  }

  async markComplete(id: string, videoId: string): Promise<void> {
    const current = await this.get(id);
    if (!current) return;
    const { offset: _offset, ...meta } = current;
    await this.writeMeta({ ...meta, status: "complete", videoId });
    await fs.promises.rm(this.dataPath(id), { force: true }).catch(() => undefined);
  }

  async remove(id: string): Promise<boolean> {
    if (!UploadStore.isValidId(id)) return false;
    const dir = this.dirFor(id);
    try {
      await fs.promises.access(dir);
    } catch (_) {
      return false;
    }
    await fs.promises.rm(dir, { recursive: true, force: true });
    return true;
  }

  /** Deletes uploads older than the TTL (and completed ones after the same delay). */
  async cleanup(now = Date.now()): Promise<number> {
    let removed = 0;
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(this.root, { withFileTypes: true });
    } catch (_) {
      return 0;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || this.busy.has(entry.name)) continue;
      const upload = await this.get(entry.name);
      const stale = upload
        ? upload.expiresAt <= now
        : // No readable sidecar: judge by the directory's age.
          await fs.promises
            .stat(this.dirFor(entry.name))
            .then((stat) => stat.mtimeMs + UPLOAD_TTL_MS <= now)
            .catch(() => true);
      if (stale) {
        await fs.promises
          .rm(this.dirFor(entry.name), { recursive: true, force: true })
          .catch(() => undefined);
        removed += 1;
      }
    }
    return removed;
  }

  private async writeMeta(meta: UploadMeta): Promise<void> {
    const file = this.metaPath(meta.id);
    await fs.promises.writeFile(`${file}.tmp`, JSON.stringify(meta));
    await fs.promises.rename(`${file}.tmp`, file);
  }
}

export class UploadTooLarge extends Error {
  constructor() {
    super("chunk exceeds the declared upload size");
    this.name = "UploadTooLarge";
  }
}

export class UploadBusy extends Error {
  constructor() {
    super("another chunk is being written to this upload");
    this.name = "UploadBusy";
  }
}
