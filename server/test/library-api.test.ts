import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { buildTestApp } from "./helpers.js";
import { Library, type VideoRow } from "../src/lib/library.js";

describe("library API", () => {
  let ctx: Awaited<ReturnType<typeof buildTestApp>>;
  let library: Library;
  let ready: VideoRow;
  let processing: VideoRow;
  let failed: VideoRow;

  beforeAll(async () => {
    ctx = await buildTestApp({ CONVERT_CONCURRENCY: "0" });
    library = new Library(ctx.app.db);
    const storage = ctx.config.videoStoragePath;
    for (const dir of ["originals", "web", "thumbs"]) {
      fs.mkdirSync(path.join(storage, dir), { recursive: true });
    }
    fs.writeFileSync(path.join(storage, "originals", "ready.mov"), Buffer.alloc(1000, 1));
    fs.writeFileSync(path.join(storage, "web", "ready.mp4"), Buffer.alloc(200, 2));
    fs.writeFileSync(path.join(storage, "thumbs", "ready.jpg"), Buffer.from("jpeg-bytes"));
    const base = {
      description: "",
      duration_ms: 60_000,
      width: 1920,
      height: 1080,
      original_size: 1000,
      original_mime: "video/quicktime",
      original_name: "IMG_0001.MOV",
      original_codec: "mov/hevc/aac",
      converted_size: null,
      error: null
    };
    ready = library.insertVideo({
      ...base,
      id: "ready00000000001",
      title: "Beach day",
      recorded_at: Date.UTC(2024, 6, 12),
      original_path: "originals/ready.mov",
      converted_path: "web/ready.mp4",
      converted_size: 200,
      thumb_path: "thumbs/ready.jpg",
      status: "ready"
    });
    processing = library.insertVideo({
      ...base,
      id: "proc000000000001",
      title: "Still converting",
      recorded_at: Date.UTC(2024, 6, 13),
      original_path: "originals/proc.mov",
      converted_path: null,
      thumb_path: null,
      status: "processing"
    });
    failed = library.insertVideo({
      ...base,
      id: "fail000000000001",
      title: "Broken",
      recorded_at: null,
      original_path: "originals/fail.mov",
      converted_path: null,
      thumb_path: null,
      status: "failed",
      error: "ffmpeg exited with 1"
    });
  });

  afterAll(async () => {
    await ctx.close();
  });

  const api = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, body?: unknown) =>
    ctx.app.inject({
      method,
      url,
      headers: { cookie: ctx.cookie },
      ...(body === undefined ? {} : { payload: body })
    });

  it("reports an overview", async () => {
    const overview = (await api("GET", "/api/library/overview")).json();
    expect(overview.videos).toEqual({ total: 3, ready: 1, processing: 1, failed: 1 });
    expect(overview.collections).toBe(0);
    expect(overview.storage).toMatchObject({ originalsBytes: 3000, convertedBytes: 200 });
    expect(overview.storage.thumbsBytes).toBe(Buffer.byteLength("jpeg-bytes"));
    expect(typeof overview.storage.freeBytes).toBe("number");
    expect(overview.jobs).toEqual({ queued: 0, running: 0 });
  });

  it("lists videos with status, search and paging filters", async () => {
    const all = (await api("GET", "/api/library/videos")).json();
    expect(all.total).toBe(3);
    // Newest recorded first; a video without a date sorts by its upload time.
    expect(all.videos.map((v: { id: string }) => v.id)).toEqual([
      failed.id,
      processing.id,
      ready.id
    ]);
    const dto = all.videos[2];
    expect(dto).toEqual({
      id: ready.id,
      metaId: `hv:${ready.id}`,
      title: "Beach day",
      description: "",
      recordedAt: Date.UTC(2024, 6, 12),
      createdAt: ready.created_at,
      updatedAt: ready.updated_at,
      durationMs: 60_000,
      width: 1920,
      height: 1080,
      status: "ready",
      progress: null,
      error: null,
      original: {
        name: "IMG_0001.MOV",
        size: 1000,
        mime: "video/quicktime",
        codec: "mov/hevc/aac"
      },
      converted: { size: 200 },
      thumbUrl: `/media/${ready.id}/poster`,
      playUrl: `/media/${ready.id}/play.mp4`,
      downloadUrl: `/media/${ready.id}/original?download=1`,
      collections: []
    });
    expect(all.videos[1]).toMatchObject({ status: "processing", progress: 0, playUrl: null });
    expect(all.videos[0]).toMatchObject({ status: "failed", error: "ffmpeg exited with 1" });

    const readyOnly = (await api("GET", "/api/library/videos?status=ready")).json();
    expect(readyOnly.total).toBe(1);
    expect(readyOnly.videos[0].id).toBe(ready.id);

    const search = (await api("GET", "/api/library/videos?q=beach")).json();
    expect(search.videos.map((v: { id: string }) => v.id)).toEqual([ready.id]);

    const page = (await api("GET", "/api/library/videos?limit=1&offset=1")).json();
    expect(page.total).toBe(3);
    expect(page.videos).toHaveLength(1);
    expect(page.videos[0].id).toBe(processing.id);

    expect((await api("GET", "/api/library/videos?status=bogus")).statusCode).toBe(400);
    expect((await api("GET", "/api/library/videos?collection=missing1")).statusCode).toBe(404);
  });

  it("edits a video with validation", async () => {
    const ok = await api("PATCH", `/api/library/videos/${ready.id}`, {
      title: "  Beach day 2024 ",
      description: "Sand everywhere",
      recordedAt: "2024-07-13T10:00:00Z"
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({
      title: "Beach day 2024",
      description: "Sand everywhere",
      recordedAt: Date.UTC(2024, 6, 13, 10)
    });
    const ms = await api("PATCH", `/api/library/videos/${ready.id}`, { recordedAt: 1700000000000 });
    expect(ms.json().recordedAt).toBe(1700000000000);
    const cleared = await api("PATCH", `/api/library/videos/${ready.id}`, { recordedAt: null });
    expect(cleared.json().recordedAt).toBeNull();

    expect((await api("PATCH", `/api/library/videos/${ready.id}`, { title: "" })).statusCode).toBe(
      400
    );
    expect(
      (await api("PATCH", `/api/library/videos/${ready.id}`, { title: "x".repeat(201) })).statusCode
    ).toBe(400);
    expect(
      (await api("PATCH", `/api/library/videos/${ready.id}`, { description: "x".repeat(2001) }))
        .statusCode
    ).toBe(400);
    const badDate = await api("PATCH", `/api/library/videos/${ready.id}`, { recordedAt: "soon" });
    expect(badDate.statusCode).toBe(400);
    expect(badDate.json()).toMatchObject({ error: "invalid_request" });
    const missing = await api("PATCH", "/api/library/videos/nope0000", { title: "x" });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: "not_found", message: "Unknown video" });
    // Restore the date for later ordering assertions.
    await api("PATCH", `/api/library/videos/${ready.id}`, { recordedAt: Date.UTC(2024, 6, 12) });
  });

  it("manages collections and membership", async () => {
    const created = await api("POST", "/api/library/collections", {
      title: "Summer 2024",
      description: "Trips"
    });
    expect(created.statusCode).toBe(201);
    const collection = created.json();
    expect(collection).toMatchObject({
      title: "Summer 2024",
      description: "Trips",
      coverVideoId: null,
      coverUrl: `/media/collections/${collection.id}/cover`,
      videoCount: 0,
      sortOrder: 0
    });
    const second = (await api("POST", "/api/library/collections", { title: "Winter" })).json();
    expect(second.sortOrder).toBe(1);
    expect((await api("POST", "/api/library/collections", { title: "" })).statusCode).toBe(400);

    // Empty collection → icon fallback.
    expect((await api("GET", collection.coverUrl)).statusCode).toBe(302);

    expect(
      (await api("PUT", `/api/library/collections/${collection.id}/videos/${ready.id}`, {}))
        .statusCode
    ).toBe(204);
    expect(
      (
        await api("PUT", `/api/library/collections/${collection.id}/videos/${processing.id}`, {
          position: 0
        })
      ).statusCode
    ).toBe(204);
    expect(
      (await api("PUT", `/api/library/collections/${collection.id}/videos/nope0000`, {})).statusCode
    ).toBe(404);

    const inCollection = (
      await api("GET", `/api/library/videos?collection=${collection.id}&status=all`)
    ).json();
    expect(inCollection.total).toBe(2);
    expect(inCollection.videos.map((v: { id: string }) => v.id)).toEqual([processing.id, ready.id]);
    expect(inCollection.videos[1].collections).toEqual([
      { id: collection.id, title: "Summer 2024" }
    ]);
    const loose = (await api("GET", "/api/library/videos?collection=none")).json();
    expect(loose.videos.map((v: { id: string }) => v.id)).toEqual([failed.id]);

    // Cover falls back to the newest ready video's thumbnail.
    const cover = await api("GET", collection.coverUrl);
    expect(cover.statusCode).toBe(200);
    expect(cover.headers["cache-control"]).toContain("max-age=3600");
    expect(cover.body).toBe("jpeg-bytes");

    const list = (await api("GET", "/api/library/collections")).json().collections;
    expect(list.map((c: { id: string; videoCount: number }) => [c.id, c.videoCount])).toEqual([
      [collection.id, 2],
      [second.id, 0]
    ]);

    const patched = await api("PATCH", `/api/library/collections/${collection.id}`, {
      title: "Summer '24",
      coverVideoId: ready.id
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({ title: "Summer '24", coverVideoId: ready.id });
    expect(
      (
        await api("PATCH", `/api/library/collections/${collection.id}`, {
          coverVideoId: failed.id
        })
      ).statusCode
    ).toBe(400);
    const uncovered = await api("PATCH", `/api/library/collections/${collection.id}`, {
      coverVideoId: null
    });
    expect(uncovered.json().coverVideoId).toBeNull();

    expect(
      (await api("PUT", "/api/library/collections/order", { ids: [second.id, collection.id] }))
        .statusCode
    ).toBe(204);
    const reordered = (await api("GET", "/api/library/collections")).json().collections;
    expect(reordered.map((c: { id: string }) => c.id)).toEqual([second.id, collection.id]);
    expect(
      (await api("PUT", "/api/library/collections/order", { ids: ["missing1"] })).statusCode
    ).toBe(404);

    expect(
      (await api("DELETE", `/api/library/collections/${collection.id}/videos/${processing.id}`))
        .statusCode
    ).toBe(204);
    expect(
      (await api("DELETE", `/api/library/collections/${collection.id}/videos/${processing.id}`))
        .statusCode
    ).toBe(404);
    expect(library.collectionsForVideo(processing.id)).toEqual([]);

    // Deleting the collection keeps its videos.
    expect((await api("DELETE", `/api/library/collections/${collection.id}`)).statusCode).toBe(204);
    expect((await api("GET", `/api/library/videos/${ready.id}`)).statusCode).toBe(200);
    expect((await api("GET", `/api/library/videos/${ready.id}`)).json().collections).toEqual([]);
    expect((await api("DELETE", `/api/library/collections/${collection.id}`)).statusCode).toBe(404);
  });

  it("requeues a failed video and deletes videos with their files", async () => {
    const requeued = await api("POST", `/api/library/videos/${failed.id}/reconvert`);
    expect(requeued.statusCode).toBe(202);
    expect(requeued.json().job).toMatchObject({ videoId: failed.id, status: "queued" });
    expect(library.getVideo(failed.id)!.status).toBe("processing");
    expect((await api("GET", "/api/library/overview")).json().jobs.queued).toBe(1);

    const files = ["originals/ready.mov", "web/ready.mp4", "thumbs/ready.jpg"].map((rel) =>
      path.join(ctx.config.videoStoragePath, rel)
    );
    expect((await api("DELETE", `/api/library/videos/${ready.id}`)).statusCode).toBe(204);
    for (const file of files) expect(fs.existsSync(file)).toBe(false);
    expect(library.getVideo(ready.id)).toBeNull();
    expect((await api("DELETE", `/api/library/videos/${ready.id}`)).statusCode).toBe(404);
  });

  it("keeps the add-on catalog limited to ready videos", async () => {
    const catalog = (await api("GET", "/addon/catalog/movie/hv-all.json")).json();
    expect(catalog.metas).toHaveLength(0);
  });
});
