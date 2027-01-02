// End-to-end: a local HTTP origin on 127.0.0.1 serves tiny ffmpeg-generated
// clips; the app (ALLOW_PRIVATE_TARGETS=true) probes, passes through, remuxes
// and transcodes them through /relay.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db.js";

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const haveFfmpeg = spawnSync(FFMPEG, ["-version"], { stdio: "ignore" }).status === 0;
const describeFfmpeg = haveFfmpeg ? describe : describe.skip;

function generate(dir: string, name: string, extra: string[]): string {
  const file = path.join(dir, name);
  const result = spawnSync(
    FFMPEG,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc=duration=2:size=160x120:rate=12",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=2",
      "-shortest",
      ...extra,
      file
    ],
    { stdio: ["ignore", "ignore", "pipe"] }
  );
  if (result.status !== 0)
    throw new Error(`ffmpeg fixture ${name} failed: ${result.stderr?.toString()}`);
  return file;
}

// 10 s clip: h264 video, English AAC + French AC3 audio, an SRT subtitle with
// one cue in the second 4 s segment.
function generateMulti(dir: string, name: string): string {
  const subs = path.join(dir, "multi.srt");
  fs.writeFileSync(subs, "1\n00:00:05,000 --> 00:00:07,000\nWorld\n\n");
  const file = path.join(dir, name);
  const result = spawnSync(
    FFMPEG,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc=duration=10:size=160x120:rate=12",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=10",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=880:duration=10",
      "-i",
      subs,
      "-map",
      "0:v",
      "-map",
      "1:a",
      "-map",
      "2:a",
      "-map",
      "3:s",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-g",
      "12",
      "-c:a:0",
      "aac",
      "-c:a:1",
      "ac3",
      "-c:s",
      "srt",
      "-metadata:s:a:0",
      "language=eng",
      "-metadata:s:a:1",
      "language=fre",
      "-metadata:s:s:0",
      "language=eng",
      "-disposition:a:0",
      "default",
      "-t",
      "10",
      file
    ],
    { stdio: ["ignore", "ignore", "pipe"] }
  );
  if (result.status !== 0)
    throw new Error(`ffmpeg fixture ${name} failed: ${result.stderr?.toString()}`);
  return file;
}

interface Origin {
  server: http.Server;
  origin: string;
  requests: Array<{ url: string; headers: http.IncomingHttpHeaders }>;
}

function startOrigin(dir: string): Promise<Origin> {
  const requests: Origin["requests"] = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: String(req.url), headers: req.headers });
    const url = new URL(String(req.url), "http://127.0.0.1");
    if (url.pathname === "/redirect.mp4") {
      res.writeHead(302, { location: "/clip.mp4" });
      return res.end();
    }
    if (url.pathname === "/live/index.m3u8") {
      res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
      return res.end(
        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg1.ts\n#EXTINF:4.0,\nhttps://cdn.example.org/seg2.ts\n#EXT-X-ENDLIST\n"
      );
    }
    if (url.pathname === "/forbidden.mp4") {
      res.writeHead(403, { "content-type": "text/plain" });
      return res.end("nope");
    }
    const file = path.join(dir, path.basename(url.pathname));
    if (!fs.existsSync(file)) {
      res.writeHead(404);
      return res.end();
    }
    const stat = fs.statSync(file);
    const type = file.endsWith(".mp4")
      ? "video/mp4"
      : file.endsWith(".mkv")
        ? "video/x-matroska"
        : "application/octet-stream";
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ""));
    if (range) {
      const start = range[1] ? Number(range[1]) : 0;
      const end = range[2] ? Math.min(Number(range[2]), stat.size - 1) : stat.size - 1;
      res.writeHead(206, {
        "content-type": type,
        "content-length": String(end - start + 1),
        "content-range": `bytes ${start}-${end}/${stat.size}`,
        "accept-ranges": "bytes",
        etag: '"fixture"'
      });
      if (req.method === "HEAD") return res.end();
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, {
      "content-type": type,
      "content-length": String(stat.size),
      "accept-ranges": "bytes",
      etag: '"fixture"',
      "last-modified": "Wed, 01 Jan 2025 00:00:00 GMT"
    });
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as { port: number };
      resolve({ server, origin: `http://127.0.0.1:${address.port}`, requests });
    });
  });
}

function relayUrl(
  prefix: string,
  sourceUrl: string,
  headers: Record<string, string> = {},
  extra: Record<string, string> = {}
) {
  const source = new URL(sourceUrl);
  const options = new URLSearchParams();
  options.set("d", `${source.protocol}//${source.host}`);
  Object.entries(extra).forEach(([key, value]) => options.set(key, value));
  Object.entries(headers).forEach(([key, value]) =>
    options.append("h", `${key}:${encodeURIComponent(value)}`)
  );
  return `${prefix}/${options.toString()}${source.pathname}${source.search}`;
}

describeFfmpeg("relay end-to-end", () => {
  let tmp: string;
  let origin: Origin;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cookies: Record<string, string>;
  let mp4Size: number;

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nuvio-relay-"));
    const fixtures = path.join(tmp, "fixtures");
    fs.mkdirSync(fixtures);
    generate(fixtures, "clip.mp4", [
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-movflags",
      "+faststart"
    ]);
    generate(fixtures, "clip.mkv", ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"]);
    generate(fixtures, "legacy.mkv", ["-c:v", "mpeg2video", "-pix_fmt", "yuv420p", "-c:a", "ac3"]);
    generateMulti(fixtures, "multi.mkv");
    mp4Size = fs.statSync(path.join(fixtures, "clip.mp4")).size;
    origin = await startOrigin(fixtures);

    const dataPath = path.join(tmp, "data");
    const config = loadConfig({
      NUVIO_PASSWORD_HASH: "x".repeat(32),
      SESSION_SECRET: "s".repeat(48),
      DATA_PATH: dataPath,
      ALLOW_PRIVATE_TARGETS: "true",
      RELAY_MAX_CONCURRENT: "2",
      RELAY_SEGMENT_SECONDS: "4",
      RELAY_IDLE_TIMEOUT_MS: "30000",
      PUBLIC_URL: "http://localhost:8080",
      WEB_DIST_PATH: path.join(tmp, "no-dist")
    });
    const db = openDatabase(config.dbPath);
    app = await buildApp(config, { db, logger: false });
    await app.ready();
    const { token } = await app.auth.issueSessionCookie(true);
    cookies = { nuvio_session: token };
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await new Promise((resolve) => origin?.server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("requires a session", async () => {
    const response = await app.inject({ url: relayUrl("/relay", `${origin.origin}/clip.mp4`) });
    expect(response.statusCode).toBe(401);
  });

  it("probes an mp4 as direct and returns the relay url", async () => {
    const response = await app.inject({
      url: relayUrl("/relay/probe", `${origin.origin}/clip.mp4`, {
        Referer: "https://embed.example/?a=1&d=2"
      }),
      cookies
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toMatchObject({
      mode: "direct",
      container: "mp4",
      videoCodec: "h264",
      audioCodec: "aac"
    });
    expect(body.durationMs).toBeGreaterThan(1500);
    expect(body.url).toBe(
      relayUrl("/relay", `${origin.origin}/clip.mp4`, { Referer: "https://embed.example/?a=1&d=2" })
    );
    expect(body.probeFailed).toBeUndefined();
  }, 30_000);

  it("passes through with range, header injection and no cookies", async () => {
    origin.requests.length = 0;
    const url = relayUrl("/relay", `${origin.origin}/clip.mp4`, {
      Referer: "https://embed.example/?a=1&d=2",
      "X-Nuvio": "yes"
    });
    const response = await app.inject({ url, cookies, headers: { range: "bytes=0-99" } });
    expect(response.statusCode).toBe(206);
    expect(response.headers["content-type"]).toBe("video/mp4");
    expect(response.headers["content-length"]).toBe("100");
    expect(response.headers["content-range"]).toBe(`bytes 0-99/${mp4Size}`);
    expect(response.headers["accept-ranges"]).toBe("bytes");
    expect(response.headers.etag).toBe('"fixture"');
    expect(response.rawPayload.length).toBe(100);
    expect(response.rawPayload.subarray(4, 8).toString("latin1")).toBe("ftyp");
    const upstream = origin.requests.at(-1)!;
    expect(upstream.headers.referer).toBe("https://embed.example/?a=1&d=2");
    expect(upstream.headers["x-nuvio"]).toBe("yes");
    expect(upstream.headers.range).toBe("bytes=0-99");
    expect(upstream.headers.cookie).toBeUndefined();
    const encodings = String(upstream.headers["accept-encoding"])
      .split(",")
      .map((token) => token.trim());
    expect(encodings.every((token) => token === "identity")).toBe(true);
  });

  it("streams the whole file with a 200 and copies last-modified", async () => {
    const response = await app.inject({
      url: relayUrl("/relay", `${origin.origin}/clip.mp4`),
      cookies
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-length"]).toBe(String(mp4Size));
    expect(response.headers["last-modified"]).toBe("Wed, 01 Jan 2025 00:00:00 GMT");
    expect(response.rawPayload.length).toBe(mp4Size);
  });

  it("answers HEAD without a body", async () => {
    const response = await app.inject({
      method: "HEAD",
      url: relayUrl("/relay", `${origin.origin}/clip.mp4`),
      cookies
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-length"]).toBe(String(mp4Size));
    expect(response.rawPayload.length).toBe(0);
  });

  it("passes upstream error statuses through", async () => {
    const response = await app.inject({
      url: relayUrl("/relay", `${origin.origin}/forbidden.mp4`),
      cookies
    });
    expect(response.statusCode).toBe(403);
  });

  it("follows redirects and reports them for a traced request", async () => {
    const trace = "a".repeat(32);
    const pending = await app.inject({ url: `/relay/nuvioReport=1&nuvioTrace=${trace}/`, cookies });
    expect(pending.statusCode).toBe(200);
    expect(pending.json()).toEqual({ status: "pending" });

    const response = await app.inject({
      url: relayUrl("/relay", `${origin.origin}/redirect.mp4`, {}, { nuvioTrace: trace }),
      cookies,
      headers: { range: "bytes=0-9" }
    });
    expect(response.statusCode).toBe(206);
    expect(response.rawPayload.length).toBe(10);

    const report = await app.inject({ url: `/relay/nuvioReport=1&nuvioTrace=${trace}/`, cookies });
    expect(report.headers["cache-control"]).toBe("no-store");
    expect(report.json()).toEqual({
      status: "resolved",
      requestedUrl: `${origin.origin}/redirect.mp4`,
      resolvedUrl: `${origin.origin}/clip.mp4`,
      sequence: 1
    });

    const invalid = await app.inject({ url: "/relay/nuvioReport=1&nuvioTrace=nope/", cookies });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toEqual({ status: "invalid" });
  });

  it("rewrites m3u8 playlists so segments go through the relay with the same headers", async () => {
    const url = relayUrl("/relay", `${origin.origin}/live/index.m3u8`, {
      Referer: "https://embed.example/"
    });
    const response = await app.inject({ url, cookies });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("application/vnd.apple.mpegurl");
    const lines = response.body.split("\n");
    expect(lines[4]).toBe(
      relayUrl("/relay", `${origin.origin}/live/seg1.ts`, { Referer: "https://embed.example/" })
    );
    expect(lines[6]).toBe(
      relayUrl("/relay", "https://cdn.example.org/seg2.ts", { Referer: "https://embed.example/" })
    );
    expect(lines[7]).toBe("#EXT-X-ENDLIST");
  });

  it("rejects bad relay urls and non-http destinations", async () => {
    expect((await app.inject({ url: "/relay/nonsense/x", cookies })).statusCode).toBe(400);
    expect(
      (await app.inject({ url: `/relay/d=${encodeURIComponent("ftp://h")}/x`, cookies })).statusCode
    ).toBe(400);
    expect(
      (
        await app.inject({
          url: `/relay/probe/d=${encodeURIComponent("file:///etc")}/passwd`,
          cookies
        })
      ).statusCode
    ).toBe(400);
  });

  async function collect(url: string, attempts = 150): Promise<string> {
    let last = "";
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const response = await app.inject({ url, cookies });
      last = `${response.statusCode}`;
      if (response.statusCode === 200) return response.body;
      if (response.statusCode !== 503) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`${url} did not become ready (${last})`);
  }

  it("probes an mkv with browser codecs as an hls session that copies the video", async () => {
    const probe = await app.inject({
      url: relayUrl("/relay/probe", `${origin.origin}/clip.mkv`),
      cookies
    });
    expect(probe.statusCode).toBe(200);
    const body = probe.json();
    expect(body).toMatchObject({
      mode: "hls",
      container: "matroska",
      videoCodec: "h264",
      audioCodec: "aac",
      videoMode: "copy"
    });
    expect(body.url).toMatch(/^\/relay\/hls\/[0-9a-f]{32}\/index\.m3u8$/);
    expect(body.audioTracks).toHaveLength(1);

    const master = await app.inject({ url: body.url, cookies });
    expect(master.statusCode).toBe(200);
    expect(master.headers["content-type"]).toContain("application/vnd.apple.mpegurl");
    expect(master.headers["cache-control"]).toBe("no-store");
    expect(master.body).toContain('#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud"');
    expect(master.body).toContain('CODECS="avc1.');
    expect(master.body.trim().endsWith("v.m3u8")).toBe(true);

    const video = await app.inject({ url: `/relay/hls/${body.sessionId}/v.m3u8`, cookies });
    expect(video.body).toContain("#EXT-X-PLAYLIST-TYPE:VOD");
    expect(video.body).toContain("#EXT-X-ENDLIST");
    expect(video.body).toContain("0_00000.ts");

    const segment = await app.inject({ url: `/relay/hls/${body.sessionId}/0_00000.ts`, cookies });
    expect(segment.statusCode).toBe(200);
    expect(segment.headers["content-type"]).toBe("video/mp2t");
    expect(Number(segment.headers["content-length"])).toBe(segment.rawPayload.length);
    expect(segment.rawPayload[0]).toBe(0x47); // MPEG-TS sync byte
    const audio = await app.inject({ url: `/relay/hls/${body.sessionId}/1_00000.ts`, cookies });
    expect(audio.statusCode).toBe(200);
    expect(audio.rawPayload[0]).toBe(0x47);

    expect(
      (await app.inject({ url: `/relay/hls/${body.sessionId}/..%2Findex.m3u8`, cookies }))
        .statusCode
    ).toBe(404);
    expect(
      (await app.inject({ url: `/relay/hls/${body.sessionId}/other.txt`, cookies })).statusCode
    ).toBe(404);
    expect(
      (await app.inject({ url: `/relay/hls/${body.sessionId}/9_00000.ts`, cookies })).statusCode
    ).toBe(404);
    expect(
      (await app.inject({ url: `/relay/hls/${"f".repeat(32)}/index.m3u8`, cookies })).statusCode
    ).toBe(404);

    // The player says goodbye: the session is gone, and only a signed-in device can end one.
    const url = `/relay/hls/${body.sessionId}`;
    expect((await app.inject({ method: "DELETE", url })).statusCode).toBe(401);
    expect((await app.inject({ url: `${url}/index.m3u8`, cookies })).statusCode).toBe(200);
    expect((await app.inject({ method: "DELETE", url, cookies })).statusCode).toBe(204);
    expect((await app.inject({ url: `${url}/index.m3u8`, cookies })).statusCode).toBe(404);
  }, 60_000);

  it("re-encodes an mpeg2/ac3 mkv", async () => {
    const probe = await app.inject({
      url: relayUrl("/relay/probe", `${origin.origin}/legacy.mkv`),
      cookies
    });
    const body = probe.json();
    expect(body).toMatchObject({
      mode: "hls",
      videoCodec: "mpeg2video",
      audioCodec: "ac3",
      videoMode: "encode"
    });
    const segment = await app.inject({ url: `/relay/hls/${body.sessionId}/0_00000.ts`, cookies });
    expect(segment.statusCode).toBe(200);
    expect(segment.rawPayload[0]).toBe(0x47);
  }, 60_000);

  it("exposes every audio track and text subtitle, and restarts ffmpeg on a seek", async () => {
    const probe = await app.inject({
      url: relayUrl("/relay/probe", `${origin.origin}/multi.mkv`),
      cookies,
      headers: { "x-nuvio-start": "9" }
    });
    const body = probe.json();
    expect(body.mode).toBe("hls");
    expect(body.audioTracks.map((track: { language: string }) => track.language)).toEqual([
      "eng",
      "fre"
    ]);
    expect(body.subtitleTracks).toHaveLength(1);
    const base = `/relay/hls/${body.sessionId}`;

    // The MKV cue index was read: segments sit on keyframes (every 1 s here).
    const videoPlaylist = (await app.inject({ url: `${base}/v.m3u8`, cookies })).body;
    expect(videoPlaylist).toContain("#EXT-X-INDEPENDENT-SEGMENTS");
    expect(videoPlaylist).toContain("#EXTINF:4.000,\n0_00000.ts");
    const master = (await app.inject({ url: `${base}/index.m3u8`, cookies })).body;
    expect(master).toContain('NAME="English · AAC 1.0",DEFAULT=YES');
    expect(master).toContain('NAME="French · AC3 1.0",DEFAULT=NO');
    expect(master).toContain('TYPE=SUBTITLES,GROUP-ID="sub",NAME="English"');
    expect(master).toContain('AUDIO="aud",SUBTITLES="sub"');
    const audioPlaylist = (await app.inject({ url: `${base}/a1.m3u8`, cookies })).body;
    expect(audioPlaylist).toContain("2_00000.ts");
    expect(audioPlaylist.match(/#EXTINF/g)).toHaveLength(3); // 10 s / 4 s
    const subPlaylist = (await app.inject({ url: `${base}/s0.m3u8`, cookies })).body;
    expect(subPlaylist).toContain("s0_1.vtt");

    // Seek first: the session starts at segment 2 without producing 0 and 1,
    // and the segment keeps the source's own timestamps (8 s in).
    const late = await app.inject({ url: `${base}/0_00002.ts`, cookies });
    expect(late.statusCode).toBe(200);
    expect(late.rawPayload[0]).toBe(0x47);
    const cacheDir = path.join(tmp, "data", "relay-cache", body.sessionId);
    expect(fs.existsSync(path.join(cacheDir, "0_00000.ts"))).toBe(false);
    const firstPts = spawnSync(
      FFMPEG.replace(/ffmpeg$/, "ffprobe"),
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "packet=pts_time",
        "-of",
        "csv=p=0",
        "-read_intervals",
        "%+#1",
        path.join(cacheDir, "0_00002.ts")
      ],
      { encoding: "utf8" }
    ).stdout.trim();
    expect(Number(firstPts.split(",")[0])).toBeGreaterThan(7.5);
    expect(Number(firstPts.split(",")[0])).toBeLessThan(8.5);

    // Back to the start: a second run from segment 0.
    const first = await app.inject({ url: `${base}/0_00000.ts`, cookies });
    expect(first.statusCode).toBe(200);
    const french = await app.inject({ url: `${base}/2_00001.ts`, cookies });
    expect(french.statusCode).toBe(200);

    const vtt = await collect(`${base}/s0_1.vtt`);
    expect(vtt).toContain("WEBVTT");
    expect(vtt).toMatch(/00:00:05\.\d{3} --> 00:00:07\.\d{3}/);
    expect(vtt).toContain("World");
    const emptyVtt = await collect(`${base}/s0_0.vtt`);
    expect(emptyVtt).not.toContain("World");
    expect(fs.existsSync(path.join(cacheDir, "s0.r1.vtt"))).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, "s0.r2.vtt"))).toBe(true);
    expect((await app.inject({ url: `${base}/0_00003.ts`, cookies })).statusCode).toBe(404);
  }, 90_000);

  it("falls back to direct when the probe fails", async () => {
    const response = await app.inject({
      url: relayUrl("/relay/probe", `${origin.origin}/missing.mp4`),
      cookies
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ mode: "direct", probeFailed: true });
  }, 30_000);
});
