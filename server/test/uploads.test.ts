import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { buildTestApp } from "./helpers.js";
import { Library } from "../src/lib/library.js";

const CHUNK = 16;

describe("resumable uploads", () => {
  let ctx: Awaited<ReturnType<typeof buildTestApp>>;
  let library: Library;

  beforeAll(async () => {
    // Worker disabled so the completed upload stays queued for assertions.
    ctx = await buildTestApp({ UPLOAD_CHUNK_BYTES: String(CHUNK), CONVERT_CONCURRENCY: "0" });
    library = new Library(ctx.app.db);
  });

  afterAll(async () => {
    await ctx.close();
  });

  const json = (method: "POST" | "PATCH" | "DELETE" | "GET", url: string, body?: unknown) =>
    ctx.app.inject({
      method,
      url,
      cookies: { nuvio_session: ctx.cookie.split("=")[1] },
      ...(body === undefined ? {} : { payload: body })
    });

  const chunk = (
    id: string,
    offset: number,
    bytes: Buffer,
    contentType = "application/offset+octet-stream"
  ) =>
    ctx.app.inject({
      method: "PATCH",
      url: `/api/uploads/${id}`,
      cookies: { nuvio_session: ctx.cookie.split("=")[1] },
      headers: { "content-type": contentType, "upload-offset": String(offset) },
      payload: bytes
    });

  it("walks create → chunks → wrong offset → complete, leaving a processing video and a queued job", async () => {
    const payload = Buffer.alloc(30);
    for (let i = 0; i < payload.length; i += 1) payload[i] = i;

    const created = await json("POST", "/api/uploads", {
      name: "IMG_0001.MOV",
      size: payload.length,
      type: "video/quicktime",
      lastModified: Date.UTC(2023, 4, 1)
    });
    expect(created.statusCode).toBe(201);
    const { uploadId, chunkSize, offset } = created.json();
    expect(chunkSize).toBe(CHUNK);
    expect(offset).toBe(0);

    const first = await chunk(uploadId, 0, payload.subarray(0, CHUNK));
    expect(first.statusCode).toBe(204);
    expect(first.headers["upload-offset"]).toBe(String(CHUNK));

    const status = (await json("GET", `/api/uploads/${uploadId}`)).json();
    expect(status).toMatchObject({ uploadId, offset: CHUNK, status: "uploading", size: 30 });

    // Replaying the first chunk is refused with the offset the client must resume from.
    const replay = await chunk(uploadId, 0, payload.subarray(0, CHUNK));
    expect(replay.statusCode).toBe(409);
    expect(replay.json()).toMatchObject({ error: "offset_mismatch", offset: CHUNK });

    // Completing early is refused too.
    const early = await json("POST", `/api/uploads/${uploadId}/complete`, {});
    expect(early.statusCode).toBe(409);
    expect(early.json().error).toBe("incomplete");

    // A chunk that would run past the declared size is rejected and discarded.
    const overflow = await chunk(uploadId, CHUNK, Buffer.alloc(CHUNK, 9));
    expect(overflow.statusCode).toBe(400);
    expect((await json("GET", `/api/uploads/${uploadId}`)).json().offset).toBe(CHUNK);

    const second = await chunk(uploadId, CHUNK, payload.subarray(CHUNK));
    expect(second.statusCode).toBe(204);
    expect(second.headers["upload-offset"]).toBe("30");

    const completed = await json("POST", `/api/uploads/${uploadId}/complete`, {
      title: "Beach day"
    });
    expect(completed.statusCode).toBe(201);
    const { video } = completed.json();
    expect(video).toMatchObject({
      title: "Beach day",
      status: "processing",
      progress: 0,
      playUrl: null,
      original: { name: "IMG_0001.MOV", size: 30, mime: "video/quicktime" }
    });
    expect(video.thumbUrl).toBe(`/media/${video.id}/poster`);

    const row = library.getVideo(video.id)!;
    expect(row.status).toBe("processing");
    expect(row.client_modified_at).toBe(Date.UTC(2023, 4, 1));
    const stored = fs.readFileSync(path.join(ctx.config.videoStoragePath, row.original_path));
    expect(stored.equals(payload)).toBe(true);

    const job = ctx.app.jobs.activeFor(video.id);
    expect(job?.status).toBe("queued");
    const jobsList = (await json("GET", "/api/library/jobs")).json().jobs;
    expect(jobsList[0]).toMatchObject({ videoId: video.id, type: "convert", status: "queued" });

    expect((await json("GET", `/api/uploads/${uploadId}`)).json().status).toBe("complete");
    expect((await json("POST", `/api/uploads/${uploadId}/complete`, {})).statusCode).toBe(409);
  });

  it("validates the create request", async () => {
    expect((await json("POST", "/api/uploads", { name: "notes.txt", size: 10 })).statusCode).toBe(
      415
    );
    const tooBig = await json("POST", "/api/uploads", {
      name: "a.mp4",
      size: 20 * 1024 * 1024 * 1024 + 1
    });
    expect(tooBig.statusCode).toBe(413);
    expect(tooBig.json()).toMatchObject({ error: "too_large" });
    expect((await json("POST", "/api/uploads", { name: "a.mp4" })).statusCode).toBe(400);
    const missingCollection = await json("POST", "/api/uploads", {
      name: "a.mp4",
      size: 10,
      collectionId: "nope1234"
    });
    expect(missingCollection.statusCode).toBe(404);
  });

  it("rejects the wrong content type, missing offsets and oversized chunks", async () => {
    const { uploadId } = (
      await json("POST", "/api/uploads", { name: "clip.mp4", size: 100 })
    ).json();
    expect((await chunk(uploadId, 0, Buffer.alloc(4), "application/octet-stream")).statusCode).toBe(
      415
    );
    const noOffset = await ctx.app.inject({
      method: "PATCH",
      url: `/api/uploads/${uploadId}`,
      cookies: { nuvio_session: ctx.cookie.split("=")[1] },
      headers: { "content-type": "application/offset+octet-stream" },
      payload: Buffer.alloc(4)
    });
    expect(noOffset.statusCode).toBe(400);
    const big = await chunk(uploadId, 0, Buffer.alloc(CHUNK + 1));
    expect(big.statusCode).toBe(413);
    expect(big.json().error).toBe("chunk_too_large");
  });

  it("deletes an upload and its temp directory", async () => {
    const { uploadId } = (await json("POST", "/api/uploads", { name: "x.mkv", size: 5 })).json();
    expect(fs.existsSync(path.join(ctx.config.uploadsPath, uploadId))).toBe(true);
    expect((await json("DELETE", `/api/uploads/${uploadId}`)).statusCode).toBe(204);
    expect(fs.existsSync(path.join(ctx.config.uploadsPath, uploadId))).toBe(false);
    expect((await json("GET", `/api/uploads/${uploadId}`)).statusCode).toBe(404);
    expect((await json("DELETE", `/api/uploads/${uploadId}`)).statusCode).toBe(404);
  });

  it("cleans up stale uploads", async () => {
    const { uploadId } = (await json("POST", "/api/uploads", { name: "old.mp4", size: 5 })).json();
    const metaPath = path.join(ctx.config.uploadsPath, uploadId, "meta.json");
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    meta.expiresAt = Date.now() - 1000;
    fs.writeFileSync(metaPath, JSON.stringify(meta));
    expect((await json("GET", `/api/uploads/${uploadId}`)).json().status).toBe("expired");
    expect((await chunk(uploadId, 0, Buffer.alloc(5))).statusCode).toBe(410);
    const removed = await ctx.app.uploads.cleanup();
    expect(removed).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(path.join(ctx.config.uploadsPath, uploadId))).toBe(false);
  });

  it("requires a session", async () => {
    const response = await ctx.app.inject({
      method: "POST",
      url: "/api/uploads",
      payload: { name: "a.mp4", size: 10 }
    });
    expect(response.statusCode).toBe(401);
  });
});
