import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildTestApp } from "./helpers.js";
import { Library } from "../src/lib/library.js";
import { ingestFile } from "../src/lib/processing.js";

function hasFfmpeg(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return true;
  } catch (_) {
    return false;
  }
}

const FFMPEG = hasFfmpeg();

// One-second synthetic clips: an H.264/AAC MP4 (plays in browsers → no
// conversion) and an MPEG-2/MP2 MKV (needs the web MP4).
function makeClips(dir: string) {
  const common = [
    "-y",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x240:rate=25:duration=1",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=1",
    "-shortest"
  ];
  const mp4 = path.join(dir, "playable.mp4");
  execFileSync(
    "ffmpeg",
    [
      ...common,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-movflags",
      "+faststart",
      mp4
    ],
    { stdio: "ignore" }
  );
  const mkv = path.join(dir, "legacy.mkv");
  execFileSync("ffmpeg", [...common, "-c:v", "mpeg2video", "-c:a", "mp2", mkv], {
    stdio: "ignore"
  });
  return { mp4, mkv };
}

describe.skipIf(!FFMPEG)("convert job worker", () => {
  let ctx: Awaited<ReturnType<typeof buildTestApp>>;
  let library: Library;
  let clips: { mp4: string; mkv: string };
  let clipDir: string;

  beforeAll(async () => {
    clipDir = fs.mkdtempSync(path.join(os.tmpdir(), "nuvio-clips-"));
    clips = makeClips(clipDir);
    ctx = await buildTestApp({ CONVERT_CONCURRENCY: "1" });
    library = new Library(ctx.app.db);
  });

  afterAll(async () => {
    await ctx.close();
    fs.rmSync(clipDir, { recursive: true, force: true });
  });

  const api = (method: "GET" | "POST" | "DELETE", url: string, body?: unknown) =>
    ctx.app.inject({
      method,
      url,
      headers: { cookie: ctx.cookie },
      ...(body === undefined ? {} : { payload: body })
    });

  const ingest = (source: string) =>
    ingestFile(
      { config: ctx.config, library },
      {
        sourcePath: source,
        originalName: path.basename(source),
        clientModifiedAt: Date.UTC(2022, 0, 2),
        mode: "copy"
      }
    );

  it("marks a browser-playable original ready without converting, with a thumbnail", async () => {
    const video = await ingest(clips.mp4);
    const job = ctx.app.jobs.enqueue(video.id);
    await ctx.app.jobs.idle();

    const row = library.getVideo(video.id)!;
    expect(row.status).toBe("ready");
    expect(row.converted_path).toBeNull();
    expect(row.duration_ms).toBeGreaterThan(500);
    expect(row.width).toBe(320);
    expect(row.height).toBe(240);
    expect(row.original_codec).toBe("mov/h264/aac");
    expect(row.thumb_path).toBe(path.join("thumbs", `${video.id}.jpg`));
    expect(fs.existsSync(path.join(ctx.config.videoStoragePath, row.thumb_path!))).toBe(true);
    // No creation date in the synthetic clip → the client's lastModified wins.
    expect(row.recorded_at).toBe(Date.UTC(2022, 0, 2));

    const done = ctx.app.jobs.get(job.id)!;
    expect(done.status).toBe("done");
    expect(done.progress).toBe(100);
    expect(done.finished_at).not.toBeNull();

    const dto = (await api("GET", `/api/library/videos/${video.id}`)).json();
    expect(dto).toMatchObject({
      status: "ready",
      progress: null,
      converted: null,
      playUrl: `/media/${video.id}/play.mp4`
    });
    // The original itself is what play.mp4 serves for unconverted videos.
    const play = await api("GET", `/media/${video.id}/play.mp4`);
    expect(play.statusCode).toBe(200);
    expect(play.headers["content-type"]).toBe("video/mp4");
    const poster = await api("GET", `/media/${video.id}/poster`);
    expect(poster.statusCode).toBe(200);
    expect(poster.headers["content-type"]).toBe("image/jpeg");
  });

  it("converts a non-playable original to a web MP4 and reports progress", async () => {
    const video = await ingest(clips.mkv);
    const job = ctx.app.jobs.enqueue(video.id);
    await ctx.app.jobs.idle();

    const row = library.getVideo(video.id)!;
    expect(row.status).toBe("ready");
    expect(row.error).toBeNull();
    expect(row.original_codec).toBe("matroska/mpeg2video/mp2");
    expect(row.converted_path).toBe(path.join("web", `${video.id}.mp4`));
    const converted = path.join(ctx.config.videoStoragePath, row.converted_path!);
    expect(fs.existsSync(converted)).toBe(true);
    expect(row.converted_size).toBe(fs.statSync(converted).size);
    expect(fs.existsSync(path.join(ctx.config.videoStoragePath, row.thumb_path!))).toBe(true);

    const done = ctx.app.jobs.get(job.id)!;
    expect(done.status).toBe("done");
    expect(done.progress).toBe(100);

    const dto = (await api("GET", `/api/library/videos/${video.id}`)).json();
    expect(dto.converted).toEqual({ size: row.converted_size });
    expect(dto.original.codec).toBe("matroska/mpeg2video/mp2");

    // reconvert requeues and runs again
    const requeued = await api("POST", `/api/library/videos/${video.id}/reconvert`);
    expect(requeued.statusCode).toBe(202);
    expect(requeued.json().video.status).toBe("processing");
    await ctx.app.jobs.idle();
    expect(library.getVideo(video.id)!.status).toBe("ready");
    const jobs = (await api("GET", "/api/library/jobs")).json().jobs;
    expect(jobs.filter((j: { videoId: string }) => j.videoId === video.id)).toHaveLength(2);
  });

  it("fails the job and the video when the file is not a video", async () => {
    const bogus = path.join(clipDir, "bogus.mp4");
    fs.writeFileSync(bogus, "definitely not a video");
    const video = await ingest(bogus);
    const job = ctx.app.jobs.enqueue(video.id);
    await ctx.app.jobs.idle();
    const row = library.getVideo(video.id)!;
    expect(row.status).toBe("failed");
    expect(row.error).toBeTruthy();
    const failed = ctx.app.jobs.get(job.id)!;
    expect(failed.status).toBe("failed");
    expect(failed.error).toBeTruthy();
    const dto = (await api("GET", `/api/library/videos/${video.id}`)).json();
    expect(dto.status).toBe("failed");
    expect(dto.error).toBe(row.error);
  });

  it("deletes a video with its files and job rows", async () => {
    const video = await ingest(clips.mkv);
    ctx.app.jobs.enqueue(video.id);
    await ctx.app.jobs.idle();
    const row = library.getVideo(video.id)!;
    const files = [row.original_path, row.converted_path!, row.thumb_path!].map((rel) =>
      path.join(ctx.config.videoStoragePath, rel)
    );
    for (const file of files) expect(fs.existsSync(file)).toBe(true);

    expect((await api("DELETE", `/api/library/videos/${video.id}`)).statusCode).toBe(204);
    for (const file of files) expect(fs.existsSync(file)).toBe(false);
    expect(library.getVideo(video.id)).toBeNull();
    expect(ctx.app.jobs.activeFor(video.id)).toBeNull();
    expect(
      (await api("GET", "/api/library/jobs"))
        .json()
        .jobs.some((j: { videoId: string }) => j.videoId === video.id)
    ).toBe(false);
    expect((await api("GET", `/api/library/videos/${video.id}`)).statusCode).toBe(404);
  });

  it("cancels a running conversion when its video is deleted", async () => {
    const video = await ingest(clips.mkv);
    ctx.app.jobs.enqueue(video.id);
    // Let the worker claim the job before deleting.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await api("DELETE", `/api/library/videos/${video.id}`)).statusCode).toBe(204);
    await ctx.app.jobs.idle();
    expect(library.getVideo(video.id)).toBeNull();
    expect(fs.existsSync(path.join(ctx.config.videoStoragePath, "web", `${video.id}.mp4`))).toBe(
      false
    );
  });
});
