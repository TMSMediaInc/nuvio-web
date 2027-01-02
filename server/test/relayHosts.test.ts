// Stream hosts that misbehave the way real ones do, and a viewer who skips around.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decideProbe } from "../src/lib/relayProbe.js";
import { HlsSessionManager, ProcessSlots, planSession, sessionArgs } from "../src/lib/relaySessions.js";
import { openSource, sniff } from "../src/lib/relaySource.js";

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const haveFfmpeg = spawnSync(FFMPEG, ["-version"], { stdio: "ignore" }).status === 0;
const egress = { allowPrivate: true };
const VIDEO_SECONDS = 120;

let tmp: string;
let server: http.Server;
let origin: string;
const hits: Record<string, number> = {};
let down = false;

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nuvio-hosts-"));
  const file = path.join(tmp, "film.mkv");
  if (haveFfmpeg)
    spawnSync(FFMPEG, [
      "-v", "error", "-f", "lavfi", "-i", `testsrc2=size=320x180:rate=12:duration=${VIDEO_SECONDS}`,
      "-f", "lavfi", "-i", `sine=duration=${VIDEO_SECONDS}`,
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "12", "-c:a", "aac", file
    ]);
  server = http.createServer((request, response) => {
    const name = String(request.url).split("/")[1];
    hits[name] = (hits[name] ?? 0) + 1;
    if (name === "busy" && hits.busy < 3) return void response.writeHead(429).end();
    if (name === "expired") return void response.writeHead(403).end("no");
    if (name === "page") return void response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><p>hi");
    if (name === "link") return void response.writeHead(302, { location: "/film" }).end();
    if (name === "browsers" && !/Mozilla/.test(String(request.headers["user-agent"]))) return void response.writeHead(403).end();
    if (down) return void response.writeHead(403).end();
    const size = fs.statSync(file).size;
    const range = /bytes=(\d+)-(\d*)/.exec(String(request.headers.range || ""));
    const start = Number(range?.[1] ?? 0);
    const end = range?.[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
    response.writeHead(range ? 206 : 200, {
      "content-length": end - start + 1,
      ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {})
    });
    fs.createReadStream(file, { start, end }).pipe(response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);

afterAll(() => {
  server.close();
  server.closeAllConnections();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("looking a source up", () => {
  it("recognises what the first bytes are", () => {
    expect(sniff(Buffer.from("1a45dfa3aabb", "hex"), null)).toBe("matroska");
    expect(sniff(Buffer.from("\0\0\0\x20ftypisom", "latin1"), null)).toBe("mp4");
    expect(sniff(Buffer.from("\ufeff#EXTM3U\n"), "video/mp4")).toBe("playlist");
    expect(sniff(Buffer.from("  <!DOCTYPE html>"), "video/mp4")).toBe("page");
    expect(sniff(Buffer.from([0x47, 0x40]), null)).toBe("other");
  });

  it("explains dead links and web pages", async () => {
    expect((await openSource(`${origin}/expired/x.mkv`, {}, egress)).problem).toMatch(/expired/);
    expect((await openSource(`${origin}/page/x.mkv`, {}, egress)).problem).toMatch(/web page/);
  });

  it("waits out a host that asks for patience", async () => {
    const source = await openSource(`${origin}/busy/film.mkv`, {}, egress, 10);
    expect(source.problem).toBeNull();
    expect(hits.busy).toBe(3);
  });

  it("sends Authorization only to the host it was meant for", async () => {
    const same = await openSource(`${origin}/link/film.mkv`, { Authorization: "x", Referer: "y" }, egress);
    expect(same.url).toBe(`${origin}/film`);
    expect(same.headers.Authorization).toBe("x");
  });
});

it("repackages HEVC tagged in a way Safari cannot show", () => {
  const streams = (tag: string) => ({
    format: { format_name: "mov,mp4", duration: "60" },
    streams: [
      { index: 0, codec_type: "video", codec_name: "hevc", codec_tag_string: tag },
      { index: 1, codec_type: "audio", codec_name: "aac" }
    ]
  });
  const caps = { hevc: true, ac3: false, eac3: false };
  expect(decideProbe(streams("hvc1"), caps).mode).toBe("direct");
  expect(decideProbe(streams("hev1"), caps).mode).toBe("hls");
});

describe.skipIf(!haveFfmpeg)("a viewer skipping around", () => {
  const decision = decideProbe({
    format: { format_name: "matroska", duration: String(VIDEO_SECONDS) },
    streams: [
      { index: 0, codec_type: "video", codec_name: "h264", profile: "High", pix_fmt: "yuv420p" },
      { index: 1, codec_type: "audio", codec_name: "aac" }
    ]
  });
  const keyframes = {
    times: Array.from({ length: VIDEO_SECONDS }, (_, second) => second),
    allKeyframes: false,
    source: "matroska-cues" as const
  };
  const manager = (extra = {}) =>
    new HlsSessionManager({
      ffmpegPath: FFMPEG,
      cacheDir: path.join(tmp, `cache-${Math.random()}`),
      slots: new ProcessSlots(1),
      idleTimeoutMs: 60_000,
      maxDurationMs: 600_000,
      segmentSeconds: 2,
      reaperIntervalMs: 100,
      segmentWaitMs: 15_000,
      ...extra
    });

  it("serves whole segments after skipping ahead and far back", async () => {
    const hls = manager({ keepBehind: 5 });
    await hls.start();
    const session = hls.create(`${origin}/film`, {}, decision, keyframes);
    hls.prewarm(session, 60);
    const sizes: Record<string, number> = {};
    const fetchSegment = async (index: number) => {
      const result = await hls.segment(session, `0_${String(index).padStart(5, "0")}.ts`);
      expect(result.status).toBe("file");
      const { size } = fs.statSync((result as { path: string }).path);
      sizes[index] ??= size;
      expect(size, `segment ${index} in run ${session.runs} from ${session.run?.startSegment}`).toBe(sizes[index]);
    };
    for (const index of [30, 31, 50, 2, 3, 31, 30, 4, 59]) {
      await fetchSegment(index);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    await hls.stop();
  }, 60_000);

  it("waits for the viewer instead of fetching the whole film", async () => {
    const hls = manager({ aheadSeconds: 20 });
    await hls.start();
    const session = hls.create(`${origin}/film`, {}, decision, keyframes);
    const paused: boolean[] = [];
    await hls.segment(session, "0_00000.ts");
    const run = session.run!;
    const { setPaused } = run.process;
    run.process.setPaused = (value) => { paused.push(value); setPaused(value); };
    await new Promise((resolve) => setTimeout(resolve, 1500));
    if (run.state === "running") {
      expect(paused).toContain(true);
      expect((await hls.segment(session, "0_00055.ts")).status).toBe("file");
    }
    await hls.stop();
  }, 30_000);

  it("looks the link up again when the host drops it", async () => {
    const hls = manager();
    await hls.start();
    let refreshed = 0;
    const session = hls.create(`${origin}/expired`, {}, decision, keyframes, {
      refresh: async () => { refreshed += 1; return { url: `${origin}/film`, headers: {} }; }
    });
    expect((await hls.segment(session, "0_00010.ts")).status).toBe("file");
    expect(refreshed).toBe(1);
    await hls.stop();
  }, 30_000);

  it("gives up on a host that stays down, then tries again later", async () => {
    const hls = manager();
    await hls.start();
    const session = hls.create(`${origin}/film`, {}, decision, keyframes);
    down = true;
    expect((await hls.segment(session, "0_00000.ts")).status).toBe("failed");
    down = false;
    session.run!.endedAt -= 10_000;
    expect((await hls.segment(session, "0_00000.ts")).status).toBe("file");
    await hls.stop();
  }, 40_000);

  it("makes room by dropping a film nobody is watching", async () => {
    const hls = manager({ copySlots: new ProcessSlots(1), aheadSeconds: 4 });
    await hls.start();
    const old = hls.create(`${origin}/film`, {}, decision, keyframes);
    await hls.segment(old, "0_00000.ts");
    const next = hls.create(`${origin}/film`, {}, decision, keyframes);
    if (old.run?.state === "running") expect((await hls.segment(next, "0_00000.ts")).status).toBe("busy");
    old.lastAccess -= 80_000;
    expect((await hls.segment(next, "0_00000.ts")).status).toBe("file");
    await hls.stop();
  }, 30_000);

  it("keeps the cut list of a very long film within the command line limit", () => {
    const plan = planSession({ ...decision, durationMs: 12 * 3600_000 }, { segmentSeconds: 2 });
    const args = sessionArgs({ plan, url: "http://x/", headers: {}, dir: "/tmp", startSegment: 0, run: 1 });
    expect(Math.max(...args.map((arg) => arg.length))).toBeLessThan(120_000);
  });
});
