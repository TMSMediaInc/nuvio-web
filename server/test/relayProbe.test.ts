import { describe, expect, it } from "vitest";
import {
  ProbeCache,
  decideProbe,
  formatFfmpegHeaders,
  normalizeContainer,
  probeCacheKey,
  type FfprobeOutput
} from "../src/lib/relayProbe.js";
import { hlsArgs, hwAccelArgs, isServableFile, remuxArgs } from "../src/lib/relaySessions.js";

function fixture(
  format: string,
  video: string | null,
  audio: string | null,
  filename = "https://host.example/file",
  extra: Partial<FfprobeOutput> = {}
): FfprobeOutput {
  const streams: FfprobeOutput["streams"] = [];
  if (video) streams.push({ index: 0, codec_type: "video", codec_name: video, duration: "7200.5" });
  if (audio) streams.push({ index: 1, codec_type: "audio", codec_name: audio });
  return { streams, format: { format_name: format, filename, duration: "7200.5" }, ...extra };
}

const MP4 = "mov,mp4,m4a,3gp,3g2,mj2";
const MKV = "matroska,webm";

describe("probe decision table", () => {
  const table: Array<[string, FfprobeOutput, "direct" | "remux" | "hls"]> = [
    ["mp4 h264/aac", fixture(MP4, "h264", "aac", "https://h/x.mp4"), "direct"],
    ["mp4 h264 no audio", fixture(MP4, "h264", null), "direct"],
    ["mov h264/mp3", fixture(MP4, "h264", "mp3", "https://h/x.mov"), "direct"],
    ["mp4 av1/opus", fixture(MP4, "av1", "opus"), "direct"],
    ["mp4 h264/flac", fixture(MP4, "h264", "flac"), "direct"],
    ["webm vp9/opus", fixture(MKV, "vp9", "opus", "https://h/x.webm"), "direct"],
    ["webm vp8/vorbis", fixture(MKV, "vp8", "vorbis", "https://h/x.webm"), "direct"],
    ["mkv vp9/opus (webm codecs)", fixture(MKV, "vp9", "opus", "https://h/x.mkv"), "direct"],
    ["mkv h264/aac", fixture(MKV, "h264", "aac", "https://h/x.mkv"), "remux"],
    ["mkv h264/mp3", fixture(MKV, "h264", "mp3", "https://h/x.mkv"), "remux"],
    ["mkv h264/opus", fixture(MKV, "h264", "opus", "https://h/x.mkv"), "remux"],
    ["mkv h264/flac", fixture(MKV, "h264", "flac", "https://h/x.mkv"), "remux"],
    ["mkv h264 no audio", fixture(MKV, "h264", null, "https://h/x.mkv"), "remux"],
    ["mkv av1/aac", fixture(MKV, "av1", "aac", "https://h/x.mkv"), "remux"],
    ["mkv hevc/aac", fixture(MKV, "hevc", "aac", "https://h/x.mkv"), "hls"],
    ["mkv h264/ac3", fixture(MKV, "h264", "ac3", "https://h/x.mkv"), "hls"],
    ["mkv h264/eac3", fixture(MKV, "h264", "eac3", "https://h/x.mkv"), "hls"],
    ["mkv h264/dts", fixture(MKV, "h264", "dts", "https://h/x.mkv"), "hls"],
    ["mkv h264/truehd", fixture(MKV, "h264", "truehd", "https://h/x.mkv"), "hls"],
    ["mkv h264/vorbis (not mp4-muxable)", fixture(MKV, "h264", "vorbis", "https://h/x.mkv"), "hls"],
    ["mp4 hevc/aac", fixture(MP4, "hevc", "aac", "https://h/x.mp4"), "hls"],
    ["mp4 h264/ac3", fixture(MP4, "h264", "ac3", "https://h/x.mp4"), "hls"],
    ["mpegts h264/aac", fixture("mpegts", "h264", "aac"), "hls"],
    ["avi mpeg4/mp3", fixture("avi", "mpeg4", "mp3"), "hls"],
    ["asf wmv3/wmav2", fixture("asf", "wmv3", "wmav2"), "hls"],
    ["mpeg mpeg2video/mp2", fixture("mpeg", "mpeg2video", "mp2"), "hls"],
    ["audio-only m4a aac", fixture(MP4, null, "aac", "https://h/x.m4a"), "direct"],
    ["audio-only mkv dts", fixture(MKV, null, "dts", "https://h/x.mka"), "hls"]
  ];

  for (const [name, input, expected] of table) {
    it(`${name} → ${expected}`, () => {
      expect(decideProbe(input).mode).toBe(expected);
    });
  }

  it("reports container, codecs and duration", () => {
    const decision = decideProbe(fixture(MKV, "h264", "aac", "https://h/x.mkv"));
    expect(decision).toEqual({
      mode: "remux",
      container: "matroska",
      videoCodec: "h264",
      audioCodec: "aac",
      durationMs: 7200500
    });
  });

  it("ignores attached cover art when picking the video stream", () => {
    const output: FfprobeOutput = {
      streams: [
        { index: 0, codec_type: "video", codec_name: "mjpeg", disposition: { attached_pic: 1 } },
        { index: 1, codec_type: "video", codec_name: "h264" },
        { index: 2, codec_type: "audio", codec_name: "aac" }
      ],
      format: { format_name: MP4, duration: "10" }
    };
    expect(decideProbe(output)).toMatchObject({
      mode: "direct",
      videoCodec: "h264",
      durationMs: 10000
    });
  });

  it("prefers the default audio track", () => {
    const output: FfprobeOutput = {
      streams: [
        { index: 0, codec_type: "video", codec_name: "h264" },
        { index: 1, codec_type: "audio", codec_name: "dts", disposition: { default: 0 } },
        { index: 2, codec_type: "audio", codec_name: "aac", disposition: { default: 1 } }
      ],
      format: { format_name: MKV, filename: "x.mkv" }
    };
    expect(decideProbe(output)).toMatchObject({
      mode: "remux",
      audioCodec: "aac",
      durationMs: null
    });
  });

  it("falls back to hls for empty or garbage output", () => {
    expect(decideProbe({}).mode).toBe("hls");
    expect(decideProbe({ streams: [], format: {} }).mode).toBe("hls");
  });

  it("normalises container names", () => {
    expect(normalizeContainer({ format_name: MP4, filename: "a.mov" })).toBe("mov");
    expect(normalizeContainer({ format_name: MP4, filename: "a.MP4?x=1" })).toBe("mp4");
    expect(normalizeContainer({ format_name: MKV, filename: "a.webm" })).toBe("webm");
    expect(normalizeContainer({ format_name: MKV, filename: "a.mkv" })).toBe("matroska");
    expect(normalizeContainer({ format_name: "hls" })).toBe("hls");
    expect(normalizeContainer(undefined)).toBeNull();
  });
});

describe("probe cache and ffmpeg argument helpers", () => {
  it("keys the cache by url and header set, order-insensitive", () => {
    expect(probeCacheKey("https://h/x", { A: "1", B: "2" })).toBe(
      probeCacheKey("https://h/x", { B: "2", A: "1" })
    );
    expect(probeCacheKey("https://h/x", { A: "1" })).not.toBe(
      probeCacheKey("https://h/x", { A: "2" })
    );
    expect(probeCacheKey("https://h/x", {})).not.toBe(probeCacheKey("https://h/y", {}));
  });

  it("expires and evicts entries", () => {
    const cache = new ProbeCache({ ttlMs: -1, maxEntries: 1 });
    const decision = decideProbe(fixture(MP4, "h264", "aac"));
    cache.set("k", decision);
    expect(cache.get("k")).toBeNull();
    const fresh = new ProbeCache({ ttlMs: 60_000, maxEntries: 1 });
    fresh.set("a", decision);
    fresh.set("b", decision);
    expect(fresh.get("a")).toBeNull();
    expect(fresh.get("b")).toEqual(decision);
  });

  it("formats headers for -headers and drops CRLF injection", () => {
    expect(formatFfmpegHeaders({ Referer: "https://a/", "X-Bad": "a\r\nInjected: 1" })).toBe(
      "Referer: https://a/\r\n"
    );
    expect(formatFfmpegHeaders({})).toBe("");
  });

  it("builds remux and hls command lines", () => {
    const remux = remuxArgs({ url: "https://h/x.mkv", headers: { Referer: "https://a/" } });
    expect(remux).toContain("-headers");
    expect(remux[remux.indexOf("-headers") + 1]).toBe("Referer: https://a/\r\n");
    expect(remux.slice(-2)).toEqual(["mp4", "pipe:1"]);
    expect(remux).toContain("copy");
    expect(remux.join(" ")).toContain("frag_keyframe+empty_moov+default_base_moof+faststart");

    const copyAudio = hlsArgs({
      url: "https://h/x.mkv",
      headers: {},
      dir: "/tmp/s",
      audioCodec: "aac"
    });
    expect(copyAudio.join(" ")).toContain("-c:a copy");
    expect(copyAudio.join(" ")).toContain("-c:v libx264");
    expect(copyAudio.join(" ")).not.toContain("-headers");
    const encodeAudio = hlsArgs({
      url: "https://h/x.mkv",
      headers: {},
      dir: "/tmp/s",
      audioCodec: "dts",
      hwaccel: "videotoolbox"
    });
    expect(encodeAudio.join(" ")).toContain("-c:a aac -ac 2 -b:a 192k");
    expect(encodeAudio.join(" ")).toContain("-c:v h264_videotoolbox");
    expect(encodeAudio.join(" ")).toContain("-hls_playlist_type event");
    expect(encodeAudio.at(-1)).toBe("/tmp/s/index.m3u8");
  });

  it("maps hwaccel names and defaults to software", () => {
    expect(hwAccelArgs(undefined).video).toContain("libx264");
    expect(hwAccelArgs("bogus").video).toContain("libx264");
    expect(hwAccelArgs("nvenc").video).toContain("h264_nvenc");
    expect(hwAccelArgs("vaapi").pre[0]).toBe("-vaapi_device");
  });

  it("only serves ffmpeg's own output file names", () => {
    expect(isServableFile("index.m3u8")).toBe(true);
    expect(isServableFile("seg00001.ts")).toBe(true);
    expect(isServableFile("../index.m3u8")).toBe(false);
    expect(isServableFile("..")).toBe(false);
    expect(isServableFile("seg1.ts/../../x")).toBe(false);
    expect(isServableFile("other.m3u8")).toBe(false);
  });
});
