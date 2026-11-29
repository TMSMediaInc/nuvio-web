import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extractTracksTarget, mapFfprobeStreams } from "../src/routes/tracks.js";
import { buildTestApp, startLocalServer } from "./helpers.js";

describe("tracks helpers", () => {
  it("decodes the encoded media url from the raw path", () => {
    const url = "https://cdn.example.com/dir/movie.mkv?token=a/b&x=1";
    expect(extractTracksTarget(`/tracks/${encodeURIComponent(url)}`)).toBe(url);
    expect(extractTracksTarget("/tracks/")).toBe("");
    expect(extractTracksTarget("/tracks/%E0%A4%A")).toBe("");
  });

  it("maps ffprobe streams to the companion track shape", () => {
    const tracks = mapFfprobeStreams([
      { index: 0, codec_type: "video", codec_name: "h264" },
      {
        index: 1,
        codec_type: "audio",
        codec_name: "eac3",
        channels: 6,
        tags: { language: "eng", title: "Surround" },
        disposition: { default: 1 }
      },
      { index: 2, codec_type: "audio", codec_name: "aac", channels: 2, tags: { language: "und" } },
      {
        index: 3,
        codec_type: "subtitle",
        codec_name: "subrip",
        tags: { language: "spa" },
        disposition: { forced: 1 }
      },
      { index: 4, codec_type: "subtitle", codec_name: "ass", tags: { title: "Signs" } },
      { index: 5, codec_type: "data", codec_name: "bin_data" }
    ]);
    expect(tracks).toEqual([
      {
        id: 0,
        type: "video",
        lang: null,
        label: null,
        codec: "MPEG4/ISO/AVC",
        codec_name: "h264",
        default: false,
        forced: false
      },
      {
        id: 1,
        type: "audio",
        lang: "eng",
        label: "Surround",
        codec: "EAC3",
        codec_name: "eac3",
        default: true,
        forced: false,
        channels: 6
      },
      {
        id: 2,
        type: "audio",
        lang: null,
        label: null,
        codec: "AAC",
        codec_name: "aac",
        default: false,
        forced: false,
        channels: 2
      },
      {
        id: 3,
        type: "text",
        lang: "spa",
        label: null,
        codec: "TEXT/UTF8",
        codec_name: "subrip",
        default: false,
        forced: true
      },
      {
        id: 4,
        type: "text",
        lang: null,
        label: "Signs",
        codec: "TEXT/ASS",
        codec_name: "ass",
        default: false,
        forced: false
      }
    ]);
  });
});

describe("GET /tracks/<url>", () => {
  it("requires a session and blocks private targets", async () => {
    const harness = await buildTestApp();
    try {
      const noSession = await harness.app.inject({
        url: `/tracks/${encodeURIComponent("https://example.com/a.mkv")}`
      });
      expect(noSession.statusCode).toBe(401);
      const privateTarget = await harness.app.inject({
        url: `/tracks/${encodeURIComponent("http://10.1.1.1/a.mkv")}`,
        headers: { cookie: harness.cookie }
      });
      expect(privateTarget.statusCode).toBe(403);
      const badPort = await harness.app.inject({
        url: `/tracks/${encodeURIComponent("http://example.com:8080/a.mkv")}`,
        headers: { cookie: harness.cookie }
      });
      expect(badPort.statusCode).toBe(400);
    } finally {
      await harness.close();
    }
  });
});

function hasFfmpeg(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return true;
  } catch (_) {
    return false;
  }
}

describe.skipIf(!hasFfmpeg())("GET /tracks/<url> with ffprobe", () => {
  let harness: Awaited<ReturnType<typeof buildTestApp>>;
  let media: Awaited<ReturnType<typeof startLocalServer>>;
  let dir = "";
  let probes = 0;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nuvio-tracks-"));
    const file = path.join(dir, "sample.mkv");
    // Tiny MKV: silent stereo audio tagged "eng" plus one SRT subtitle track.
    const srt = path.join(dir, "sub.srt");
    fs.writeFileSync(srt, "1\n00:00:00,000 --> 00:00:01,000\nhi\n");
    execFileSync(
      "ffmpeg",
      [
        "-nostdin",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "anullsrc=r=48000:cl=stereo",
        "-i",
        srt,
        "-map",
        "0:a",
        "-map",
        "1:s",
        "-c:a",
        "aac",
        "-c:s",
        "srt",
        "-metadata:s:a:0",
        "language=eng",
        "-metadata:s:s:0",
        "language=spa",
        "-t",
        "1",
        file
      ],
      { stdio: "ignore", timeout: 30_000 }
    );
    const bytes = fs.readFileSync(file);
    media = await startLocalServer((request, response) => {
      probes += 1;
      const range = String(request.headers.range || "");
      const match = range.match(/bytes=(\d+)-(\d*)/);
      if (match) {
        const start = Number(match[1]);
        const end = match[2] ? Math.min(Number(match[2]), bytes.length - 1) : bytes.length - 1;
        response.writeHead(206, {
          "content-type": "video/x-matroska",
          "content-range": `bytes ${start}-${end}/${bytes.length}`,
          "content-length": String(end - start + 1),
          "accept-ranges": "bytes"
        });
        response.end(bytes.subarray(start, end + 1));
        return;
      }
      response.writeHead(200, {
        "content-type": "video/x-matroska",
        "content-length": String(bytes.length),
        "accept-ranges": "bytes"
      });
      response.end(bytes);
    });
    harness = await buildTestApp({ ALLOW_PRIVATE_TARGETS: "true" });
  });
  afterAll(async () => {
    await harness.close();
    await media.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("lists audio and subtitle tracks and caches the result", async () => {
    const url = `/tracks/${encodeURIComponent(`${media.url}/sample.mkv`)}`;
    const first = await harness.app.inject({ url, headers: { cookie: harness.cookie } });
    expect(first.statusCode).toBe(200);
    const tracks = first.json();
    expect(tracks.find((track: { type: string }) => track.type === "audio")).toMatchObject({
      lang: "eng",
      codec: "AAC"
    });
    expect(tracks.find((track: { type: string }) => track.type === "text")).toMatchObject({
      lang: "spa",
      codec: "TEXT/UTF8"
    });
    const requestsAfterFirst = probes;
    const second = await harness.app.inject({ url, headers: { cookie: harness.cookie } });
    expect(second.json()).toEqual(tracks);
    expect(probes).toBe(requestsAfterFirst);
  });
});
