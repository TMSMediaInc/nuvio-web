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
    mp4Size = fs.statSync(path.join(fixtures, "clip.mp4")).size;
    origin = await startOrigin(fixtures);

    const dataPath = path.join(tmp, "data");
    const config = loadConfig({
      NUVIO_PASSWORD_HASH: "x".repeat(32),
      SESSION_SECRET: "s".repeat(48),
      DATA_PATH: dataPath,
      ALLOW_PRIVATE_TARGETS: "true",
      RELAY_MAX_CONCURRENT: "2",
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

  it("probes an mkv as remux and remuxes it to fragmented mp4", async () => {
    const probe = await app.inject({
      url: relayUrl("/relay/probe", `${origin.origin}/clip.mkv`),
      cookies
    });
    expect(probe.statusCode).toBe(200);
    const body = probe.json();
    expect(body).toMatchObject({
      mode: "remux",
      container: "matroska",
      videoCodec: "h264",
      audioCodec: "aac"
    });
    expect(body.url).toContain("nuvioMode=remux");
    expect(body.url).toMatch(/\/clip\.mkv$/);

    const head = await app.inject({ method: "HEAD", url: body.url, cookies });
    expect(head.statusCode).toBe(200);
    expect(head.headers["content-type"]).toBe("video/mp4");

    const response = await app.inject({ url: body.url, cookies, headers: { range: "bytes=0-10" } });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("video/mp4");
    expect(response.headers["accept-ranges"]).toBe("none");
    expect(response.headers["content-length"]).toBeUndefined();
    const payload = response.rawPayload;
    expect(payload.length).toBeGreaterThan(1000);
    expect(payload.subarray(4, 8).toString("latin1")).toBe("ftyp");
    expect(payload.includes(Buffer.from("moof"))).toBe(true);
  }, 30_000);

  it("remuxes without the nuvioMode hint when the probe decision is cached", async () => {
    const response = await app.inject({
      url: relayUrl("/relay", `${origin.origin}/clip.mkv`),
      cookies
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("video/mp4");
    expect(response.rawPayload.subarray(4, 8).toString("latin1")).toBe("ftyp");
  }, 30_000);

  it("transcodes an mpeg2/ac3 mkv to hls", async () => {
    const probe = await app.inject({
      url: relayUrl("/relay/probe", `${origin.origin}/legacy.mkv`),
      cookies
    });
    expect(probe.statusCode).toBe(200);
    const body = probe.json();
    expect(body).toMatchObject({
      mode: "hls",
      container: "matroska",
      videoCodec: "mpeg2video",
      audioCodec: "ac3"
    });
    expect(body.url).toMatch(/^\/relay\/hls\/[0-9a-f]{32}\/index\.m3u8$/);
    expect(body.sessionId).toMatch(/^[0-9a-f]{32}$/);

    const playlist = await app.inject({ url: body.url, cookies });
    expect(playlist.statusCode).toBe(200);
    expect(playlist.headers["content-type"]).toContain("application/vnd.apple.mpegurl");
    expect(playlist.headers["cache-control"]).toBe("no-store");
    expect(playlist.body).toContain("#EXTM3U");
    expect(playlist.body).toContain("#EXT-X-PLAYLIST-TYPE:EVENT");

    // Wait for ffmpeg to finish the 2 s clip so the segment list is final.
    let final = playlist.body;
    for (let attempt = 0; attempt < 100 && !final.includes("#EXT-X-ENDLIST"); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      final = (await app.inject({ url: body.url, cookies })).body;
    }
    expect(final).toContain("#EXT-X-ENDLIST");
    const segment = final.split("\n").find((line) => /^seg\d+\.ts$/.test(line));
    expect(segment).toBeDefined();

    const segmentResponse = await app.inject({
      url: `/relay/hls/${body.sessionId}/${segment}`,
      cookies
    });
    expect(segmentResponse.statusCode).toBe(200);
    expect(segmentResponse.headers["content-type"]).toBe("video/mp2t");
    expect(Number(segmentResponse.headers["content-length"])).toBe(
      segmentResponse.rawPayload.length
    );
    expect(segmentResponse.rawPayload[0]).toBe(0x47); // MPEG-TS sync byte

    expect(
      (await app.inject({ url: `/relay/hls/${body.sessionId}/..%2Findex.m3u8`, cookies }))
        .statusCode
    ).toBe(404);
    expect(
      (await app.inject({ url: `/relay/hls/${body.sessionId}/other.txt`, cookies })).statusCode
    ).toBe(404);
    expect(
      (await app.inject({ url: `/relay/hls/${"f".repeat(32)}/index.m3u8`, cookies })).statusCode
    ).toBe(404);
  }, 60_000);

  it("falls back to direct when the probe fails", async () => {
    const response = await app.inject({
      url: relayUrl("/relay/probe", `${origin.origin}/missing.mp4`),
      cookies
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ mode: "direct", probeFailed: true });
  }, 30_000);
});
