import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { loadConfig } from "../src/config.js";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import { Library } from "../src/lib/library.js";

describe("home-video add-on and media routes", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let dataPath: string;
  let cookie: string;
  let videoId: string;
  let collectionId: string;

  beforeAll(async () => {
    dataPath = fs.mkdtempSync(path.join(os.tmpdir(), "nuvio-web-addon-"));
    const config = loadConfig({
      NUVIO_PASSWORD_HASH:
        "$argon2id$v=19$m=65536,t=3,p=1$placeholderplaceholder$placeholderplaceholderplaceholder",
      SESSION_SECRET: "0123456789abcdef0123456789abcdef0123456789",
      DATA_PATH: dataPath,
      PUBLIC_URL: "http://nuvio.test",
      WEB_DIST_PATH: path.join(dataPath, "missing-dist")
    });
    const db = new Database(":memory:");
    migrate(db);
    const library = new Library(db);
    const storage = config.videoStoragePath;
    fs.mkdirSync(path.join(storage, "originals"), { recursive: true });
    fs.mkdirSync(path.join(storage, "web"), { recursive: true });
    fs.writeFileSync(path.join(storage, "originals", "clip.mov"), Buffer.alloc(1000, 1));
    fs.writeFileSync(path.join(storage, "web", "clip.mp4"), Buffer.from("0123456789abcdefghij"));
    const collection = library.upsertCollection({ title: "Summer 2024" });
    collectionId = collection.id;
    const video = library.insertVideo({
      id: "abcdef1234567890",
      title: "Beach day",
      description: "",
      recorded_at: Date.UTC(2024, 6, 12),
      duration_ms: 185_000,
      width: 1920,
      height: 1080,
      original_path: "originals/clip.mov",
      original_size: 1000,
      original_mime: "video/quicktime",
      original_name: "IMG_0001.MOV",
      original_codec: "mov/hevc/aac",
      converted_path: "web/clip.mp4",
      converted_size: 20,
      thumb_path: null,
      status: "ready",
      error: null
    });
    videoId = video.id;
    library.addToCollection(collection.id, video.id);
    library.insertVideo({
      ...video,
      id: "processing000001",
      title: "Still converting",
      status: "processing",
      converted_path: null
    });

    app = await buildApp(config, { db, logger: false });
    await app.ready();
    cookie = (await app.auth.issueSessionCookie(true)).token;
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(dataPath, { recursive: true, force: true });
  });

  const get = (url: string, headers: Record<string, string> = {}) =>
    app.inject({ method: "GET", url, cookies: { nuvio_session: cookie }, headers });

  it("lists one catalog per collection plus the all/search catalog", async () => {
    const manifest = (await get("/addon/manifest.json")).json();
    expect(manifest.catalogs.map((c: { id: string }) => c.id)).toEqual([
      `hv-album-${collectionId}`,
      "hv-all"
    ]);
    expect(manifest.idPrefixes).toEqual(["hv:"]);
  });

  it("returns ready videos only, with Stremio fields", async () => {
    const all = (await get("/addon/catalog/movie/hv-all.json")).json();
    expect(all.metas).toHaveLength(1);
    expect(all.metas[0]).toMatchObject({
      id: `hv:${videoId}`,
      type: "movie",
      name: "Beach day",
      releaseInfo: "2024",
      runtime: "3 min"
    });
    const album = (await get(`/addon/catalog/movie/hv-album-${collectionId}.json`)).json();
    expect(album.metas.map((m: { id: string }) => m.id)).toEqual([`hv:${videoId}`]);
    const search = (await get("/addon/catalog/movie/hv-all/search=nothing.json")).json();
    expect(search.metas).toHaveLength(0);
    const meta = (await get(`/addon/meta/movie/hv:${videoId}.json`)).json();
    expect(meta.meta.genres).toEqual(["Summer 2024"]);
    expect((await get("/addon/meta/movie/hv:processing000001.json")).statusCode).toBe(404);
  });

  it("offers the converted copy first and the original second", async () => {
    const streams = (await get(`/addon/stream/movie/hv:${videoId}.json`)).json().streams;
    expect(streams).toHaveLength(2);
    expect(streams[0].url).toBe(`http://nuvio.test/media/${videoId}/play.mp4`);
    expect(streams[1].url).toBe(`http://nuvio.test/media/${videoId}/original`);
    expect(streams[1].behaviorHints.filename).toBe("IMG_0001.MOV");
  });

  it("serves media with Range support and rejects bad ranges", async () => {
    const full = await get(`/media/${videoId}/play.mp4`);
    expect(full.statusCode).toBe(200);
    expect(full.headers["accept-ranges"]).toBe("bytes");
    expect(full.body).toBe("0123456789abcdefghij");

    const partial = await get(`/media/${videoId}/play.mp4`, { range: "bytes=5-9" });
    expect(partial.statusCode).toBe(206);
    expect(partial.headers["content-range"]).toBe("bytes 5-9/20");
    expect(partial.body).toBe("56789");

    const tail = await get(`/media/${videoId}/play.mp4`, { range: "bytes=-3" });
    expect(tail.body).toBe("hij");

    expect((await get(`/media/${videoId}/play.mp4`, { range: "bytes=50-" })).statusCode).toBe(416);
    expect(
      (await get(`/media/${videoId}/play.mp4`, { range: "bytes=0-" })).headers["content-range"]
    ).toBe("bytes 0-19/20");
  });

  it("downloads the original with its file name and refuses path tricks", async () => {
    const download = await get(`/media/${videoId}/original?download=1`);
    expect(download.statusCode).toBe(200);
    expect(download.headers["content-disposition"]).toContain("IMG_0001.MOV");
    expect(download.headers["content-type"]).toBe("video/quicktime");
    expect((await get("/media/..%2F..%2Fetc/original")).statusCode).toBe(404);
    expect((await get("/media/nope/poster")).statusCode).toBe(302);
  });
});
