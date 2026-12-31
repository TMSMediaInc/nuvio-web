import { describe, expect, it } from "vitest";
import {
  NO_CAPS,
  ProbeCache,
  decideProbe,
  formatFfmpegHeaders,
  h264CodecsAttribute,
  normalizeContainer,
  parseClientCaps,
  probeCacheKey,
  type ClientCaps,
  type FfprobeOutput,
  type FfprobeStream
} from "../src/lib/relayProbe.js";
import {
  audioRenditionName,
  hwAccelArgs,
  isServableFile,
  planSession,
  seekTarget,
  sessionArgs
} from "../src/lib/relaySessions.js";

function fixture(
  format: string,
  video: string | null,
  audio: string | null,
  filename = "https://host.example/file",
  extra: Partial<FfprobeOutput> = {}
): FfprobeOutput {
  const streams: FfprobeOutput["streams"] = [];
  if (video)
    streams.push({
      index: 0,
      codec_type: "video",
      codec_name: video,
      duration: "7200.5",
      profile: video === "h264" ? "High" : video === "hevc" ? "Main" : undefined,
      level: video === "h264" ? 41 : undefined,
      pix_fmt: "yuv420p",
      width: 1920,
      height: 1080
    });
  if (audio) streams.push({ index: 1, codec_type: "audio", codec_name: audio, channels: 6 });
  return { streams, format: { format_name: format, filename, duration: "7200.5" }, ...extra };
}

const MP4 = "mov,mp4,m4a,3gp,3g2,mj2";
const MKV = "matroska,webm";
const SAFARI: ClientCaps = { hevc: true, ac3: true, eac3: true };
const HW_CHROME: ClientCaps = { hevc: true, ac3: false, eac3: false };

describe("probe decision table", () => {
  const table: Array<[string, FfprobeOutput, "direct" | "hls", ClientCaps?]> = [
    ["mp4 h264/aac", fixture(MP4, "h264", "aac", "https://h/x.mp4"), "direct"],
    ["mp4 h264 no audio", fixture(MP4, "h264", null), "direct"],
    ["mov h264/mp3", fixture(MP4, "h264", "mp3", "https://h/x.mov"), "direct"],
    ["mp4 av1/opus", fixture(MP4, "av1", "opus"), "direct"],
    ["mp4 h264/flac", fixture(MP4, "h264", "flac"), "direct"],
    ["webm vp9/opus", fixture(MKV, "vp9", "opus", "https://h/x.webm"), "direct"],
    ["webm vp8/vorbis", fixture(MKV, "vp8", "vorbis", "https://h/x.webm"), "direct"],
    ["mkv vp9/opus (webm codecs)", fixture(MKV, "vp9", "opus", "https://h/x.mkv"), "direct"],
    ["mkv vp9/opus on Safari", fixture(MKV, "vp9", "opus", "https://h/x.mkv"), "hls", SAFARI],
    ["mkv h264/aac", fixture(MKV, "h264", "aac", "https://h/x.mkv"), "hls"],
    ["mkv h264/mp3", fixture(MKV, "h264", "mp3", "https://h/x.mkv"), "hls"],
    ["mkv h264 no audio", fixture(MKV, "h264", null, "https://h/x.mkv"), "hls"],
    ["mkv hevc/aac", fixture(MKV, "hevc", "aac", "https://h/x.mkv"), "hls"],
    ["mkv h264/ac3", fixture(MKV, "h264", "ac3", "https://h/x.mkv"), "hls"],
    ["mkv h264/dts", fixture(MKV, "h264", "dts", "https://h/x.mkv"), "hls"],
    ["mkv h264/truehd", fixture(MKV, "h264", "truehd", "https://h/x.mkv"), "hls"],
    ["mp4 hevc/aac", fixture(MP4, "hevc", "aac", "https://h/x.mp4"), "hls"],
    ["mp4 hevc/aac on Safari", fixture(MP4, "hevc", "aac", "https://h/x.mp4"), "direct", SAFARI],
    [
      "mp4 hevc/aac on hw Chrome",
      fixture(MP4, "hevc", "aac", "https://h/x.mp4"),
      "direct",
      HW_CHROME
    ],
    ["mp4 h264/ac3", fixture(MP4, "h264", "ac3", "https://h/x.mp4"), "hls"],
    ["mp4 h264/ac3 on Safari", fixture(MP4, "h264", "ac3", "https://h/x.mp4"), "direct", SAFARI],
    ["mp4 h264/eac3", fixture(MP4, "h264", "eac3", "https://h/x.mp4"), "hls"],
    ["mp4 h264/eac3 on Safari", fixture(MP4, "h264", "eac3", "https://h/x.mp4"), "direct", SAFARI],
    ["mp4 h264/dts", fixture(MP4, "h264", "dts", "https://h/x.mp4"), "hls", SAFARI],
    ["mpegts h264/aac", fixture("mpegts", "h264", "aac"), "hls"],
    ["avi mpeg4/mp3", fixture("avi", "mpeg4", "mp3"), "hls"],
    ["asf wmv3/wmav2", fixture("asf", "wmv3", "wmav2"), "hls"],
    ["mpeg mpeg2video/mp2", fixture("mpeg", "mpeg2video", "mp2"), "hls"],
    ["audio-only m4a aac", fixture(MP4, null, "aac", "https://h/x.m4a"), "direct"],
    ["audio-only mkv dts", fixture(MKV, null, "dts", "https://h/x.mka"), "hls"]
  ];

  for (const [name, input, expected, caps] of table) {
    it(`${name} → ${expected}`, () => {
      expect(decideProbe(input, caps ?? NO_CAPS).mode).toBe(expected);
    });
  }

  it("sends a second audio track through the session so it can be switched", () => {
    const output = fixture(MP4, "h264", "aac", "https://h/x.mp4");
    output.streams!.push({
      index: 2,
      codec_type: "audio",
      codec_name: "aac",
      tags: { language: "fre" }
    });
    expect(decideProbe(output).mode).toBe("hls");
    expect(decideProbe(output).audioTracks.map((track) => track.language)).toEqual([null, "fre"]);
  });

  it("re-encodes 10-bit H.264, which no browser decodes", () => {
    const output = fixture(MP4, "h264", "aac", "https://h/x.mp4");
    output.streams![0].profile = "High 10";
    output.streams![0].pix_fmt = "yuv420p10le";
    const decision = decideProbe(output);
    expect(decision.mode).toBe("hls");
    expect(decision.video?.copyable).toBe(false);
  });

  it("copies H.264 with an unknown profile and reports the CODECS string", () => {
    const output = fixture(MKV, "h264", "ac3", "https://h/x.mkv");
    delete output.streams![0].profile;
    expect(decideProbe(output).video).toMatchObject({
      copyable: true,
      codecsAttribute: "avc1.640029"
    });
    expect(h264CodecsAttribute("Main", 40)).toBe("avc1.4d0028");
    expect(h264CodecsAttribute("Constrained Baseline", 31)).toBe("avc1.42e01f");
    expect(h264CodecsAttribute("High 4:4:4 Predictive", 31)).toBeNull();
  });

  it("never copies Dolby Vision profile 5, even on an HEVC-capable browser", () => {
    const output = fixture(MP4, "hevc", "eac3", "https://h/x.mp4");
    output.streams![0].side_data_list = [
      { side_data_type: "DOVI configuration record", dv_profile: 5 }
    ];
    expect(decideProbe(output, SAFARI)).toMatchObject({ mode: "hls", video: { copyable: false } });
    output.streams![0].side_data_list = [
      { side_data_type: "DOVI configuration record", dv_profile: 8 }
    ];
    expect(decideProbe(output, SAFARI)).toMatchObject({
      mode: "direct",
      video: { copyable: true }
    });
  });

  it("marks HDR video and text subtitle tracks", () => {
    const output = fixture(MKV, "hevc", "dts", "https://h/x.mkv");
    output.streams![0].color_transfer = "smpte2084";
    output.streams!.push(
      {
        index: 2,
        codec_type: "subtitle",
        codec_name: "subrip",
        tags: { language: "eng", title: "SDH" }
      },
      {
        index: 3,
        codec_type: "subtitle",
        codec_name: "hdmv_pgs_subtitle",
        tags: { language: "eng" }
      }
    );
    const decision = decideProbe(output);
    expect(decision.video?.hdr).toBe(true);
    expect(decision.subtitleTracks).toEqual([
      {
        index: 2,
        codec: "subrip",
        language: "eng",
        title: "SDH",
        isDefault: false,
        forced: false,
        text: true
      },
      {
        index: 3,
        codec: "hdmv_pgs_subtitle",
        language: "eng",
        title: null,
        isDefault: false,
        forced: false,
        text: false
      }
    ]);
  });

  it("reports container, codecs and duration", () => {
    const decision = decideProbe(fixture(MKV, "h264", "aac", "https://h/x.mkv"));
    expect(decision).toMatchObject({
      mode: "hls",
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
        { index: 1, codec_type: "video", codec_name: "h264", profile: "High", level: 40 },
        { index: 2, codec_type: "audio", codec_name: "aac" }
      ],
      format: { format_name: MP4, duration: "10" }
    };
    expect(decideProbe(output)).toMatchObject({
      mode: "direct",
      videoCodec: "h264",
      durationMs: 10000,
      video: { index: 1 }
    });
  });

  it("prefers the default audio track for the headline codec", () => {
    const output: FfprobeOutput = {
      streams: [
        { index: 0, codec_type: "video", codec_name: "h264", profile: "High", level: 40 },
        { index: 1, codec_type: "audio", codec_name: "dts", disposition: { default: 0 } },
        { index: 2, codec_type: "audio", codec_name: "aac", disposition: { default: 1 } }
      ],
      format: { format_name: MKV, filename: "x.mkv" }
    };
    expect(decideProbe(output)).toMatchObject({
      mode: "hls",
      audioCodec: "aac",
      durationMs: null
    });
  });

  it("falls back to hls for empty or garbage output", () => {
    expect(decideProbe({}).mode).toBe("hls");
    expect(decideProbe({ streams: [], format: {} }).mode).toBe("hls");
  });

  it("parses the client capability list", () => {
    expect(parseClientCaps("hevc,eac3")).toEqual({ hevc: true, ac3: false, eac3: true });
    expect(parseClientCaps(null)).toEqual(NO_CAPS);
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
  it("keys the cache by url, header set and capabilities, order-insensitive", () => {
    const a = probeCacheKey("https://h/x", { A: "1", B: "2" });
    const b = probeCacheKey("https://h/x", { B: "2", A: "1" });
    expect(a).toBe(b);
    expect(probeCacheKey("https://h/x", { A: "1" })).not.toBe(a);
    expect(probeCacheKey("https://h/x", { A: "1", B: "2" }, SAFARI)).not.toBe(a);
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

  it("plans a session: copied video, AAC renditions per track, text subtitles", () => {
    const output = fixture(MKV, "h264", "ac3", "https://h/x.mkv");
    output.streams!.push(
      { index: 2, codec_type: "audio", codec_name: "aac", channels: 2, tags: { language: "fre" } },
      { index: 3, codec_type: "subtitle", codec_name: "subrip", tags: { language: "eng" } },
      { index: 4, codec_type: "subtitle", codec_name: "hdmv_pgs_subtitle" }
    );
    // Keyframes every 5 s: segments are 5 s and sit on them.
    const keyframeTimes = Array.from({ length: 1441 }, (_, i) => i * 5);
    const plan = planSession(decideProbe(output), {
      segmentSeconds: 4,
      keyframes: { times: keyframeTimes, allKeyframes: false, source: "matroska-cues" }
    });
    expect(plan.live).toBe(false);
    expect(plan.segmentCount).toBe(1441);
    expect(plan.boundaries.slice(0, 3)).toEqual([0, 5, 10]);
    expect(plan.independent).toBe(true);
    expect(plan.video).toMatchObject({ index: 0, copy: true, codecs: "avc1.640029" });
    expect(plan.audio).toEqual([
      {
        index: 1,
        copy: false,
        name: "Audio 1 · AC3 5.1",
        language: null,
        channels: 2,
        isDefault: false
      },
      {
        index: 2,
        copy: true,
        name: "French · AAC 2.0",
        language: "fre",
        channels: 2,
        isDefault: false
      }
    ]);
    expect(plan.subtitles).toEqual([
      { index: 3, name: "English", language: "eng", isDefault: false, forced: false }
    ]);

    const args = sessionArgs({
      plan,
      url: "https://h/x.mkv",
      headers: { Referer: "https://a/" },
      dir: "/tmp/s",
      startSegment: 30,
      run: 2
    });
    const line = args.join(" ");
    expect(args[args.indexOf("-headers") + 1]).toBe("Referer: https://a/\r\n");
    // Segment 30 starts at 150 s; ffmpeg is asked for 150.5 so its early-seek
    // heuristic still lands on that keyframe. Timestamps stay absolute.
    expect(line).toContain("-ss 150.500 -copyts -i https://h/x.mkv");
    expect(line).not.toContain("start_at_zero");
    expect(line).toContain("-map 0:0 -c:v copy -sn -dn -f segment -segment_format mpegts");
    expect(line).toContain("-segment_format_options mpegts_copyts=1");
    expect(line).toContain("-segment_times 155.000,160.000,165.000");
    expect(line).toContain("-segment_start_number 30");
    expect(line).toContain("/tmp/s/0_%05d.ts -map 0:1 -c:a aac -ac 2 -b:a 192k -sn -dn -f segment");
    expect(line).toContain("/tmp/s/1_%05d.ts -map 0:2 -c:a copy -sn -dn -f segment");
    expect(line).toContain("/tmp/s/2_%05d.ts");
    expect(line).toContain("-map 0:3 -c:s webvtt -flush_packets 1 -f webvtt /tmp/s/s0.r2.vtt");
    expect(line).not.toContain("force_key_frames");
    expect(line).not.toContain("break_non_keyframes");
    expect(line).not.toContain("var_stream_map");
  });

  it("cuts by time without an index and seeks half a keyframe gap at most", () => {
    const plan = planSession(decideProbe(fixture(MKV, "h264", "ac3", "https://h/x.mkv")), {
      segmentSeconds: 4
    });
    expect(plan.keyframes).toBeNull();
    expect(plan.independent).toBe(false);
    expect(plan.boundaries.slice(0, 3)).toEqual([0, 4, 8]);
    const line = sessionArgs({
      plan,
      url: "https://h/x.mkv",
      headers: {},
      dir: "/tmp/s",
      startSegment: 2,
      run: 1
    }).join(" ");
    expect(line).toContain("-ss 8.500 -copyts");
    expect(line).toContain("-break_non_keyframes 1");
    expect(seekTarget(0, 2)).toBe(0);
    expect(seekTarget(12, 14)).toBe(12.5);
    expect(seekTarget(12, 12.4)).toBeCloseTo(12.2);
    expect(seekTarget(12, null)).toBe(12.5);
  });

  it("encodes video it cannot copy, with keyframes on segment boundaries and tone mapping", () => {
    const output = fixture(MKV, "hevc", "dts", "https://h/x.mkv");
    output.streams![0].color_transfer = "arib-std-b67";
    output.streams![0].height = 2160;
    output.streams![0].width = 3840;
    const plan = planSession(decideProbe(output), { segmentSeconds: 4 });
    expect(plan.video?.copy).toBe(false);
    const line = sessionArgs({
      plan,
      url: "https://h/x.mkv",
      headers: {},
      dir: "/tmp/s",
      startSegment: 0,
      run: 1,
      maxHeight: 1080
    }).join(" ");
    expect(line).not.toContain("-ss");
    expect(line).toContain("-c:v libx264");
    expect(line).toContain("-vf scale=w=-2:h=1080,zscale=t=linear:npl=100");
    expect(line).toContain("-force_key_frames 4.000,8.000,12.000");
    expect(line).toContain("-segment_times 4.000,8.000,12.000");
    expect(plan.independent).toBe(true);
    expect(line).toContain("-map 0:1 -c:a aac");

    const hw = sessionArgs({
      plan,
      url: "https://h/x.mkv",
      headers: {},
      dir: "/tmp/s",
      startSegment: 3,
      run: 1,
      hwaccel: "videotoolbox"
    }).join(" ");
    expect(hw).toContain("-c:v h264_videotoolbox");
    // Encoded video starts exactly at the boundary (accurate seek).
    expect(hw).toContain("-ss 12.000 -copyts");
    expect(hw).toContain("-force_key_frames 16.000,20.000");
  });

  it("uses a sliding live window when the duration is unknown", () => {
    const output = fixture("mpegts", "h264", "aac");
    delete output.format!.duration;
    delete output.streams![0].duration;
    const plan = planSession(decideProbe(output));
    expect(plan.live).toBe(true);
    const line = sessionArgs({
      plan,
      url: "http://h/live.ts",
      headers: {},
      dir: "/tmp/s",
      startSegment: 0,
      run: 1
    }).join(" ");
    expect(line).toContain("-hls_list_size 90");
    expect(line).toContain("delete_segments");
    expect(line).toContain("-var_stream_map v:0,agroup:aud a:0,agroup:aud");
    expect(line).toContain("-hls_ts_options mpegts_copyts=1");
    expect(line).not.toContain("-hls_playlist_type");
    expect(line).not.toContain("-f segment");
  });

  it("names audio renditions from title, language, codec and layout", () => {
    const track = (extra: Partial<FfprobeStream>) =>
      decideProbe({
        streams: [
          { index: 0, codec_type: "video", codec_name: "h264", profile: "High" },
          { index: 1, codec_type: "audio", ...extra }
        ],
        format: { format_name: MKV, filename: "x.mkv" }
      }).audioTracks[0];
    expect(
      audioRenditionName(
        track({
          codec_name: "eac3",
          channels: 6,
          channel_layout: "5.1(side)",
          tags: { language: "eng" }
        }),
        0
      )
    ).toBe("English · EAC3 5.1");
    expect(
      audioRenditionName(
        track({ codec_name: "aac", channels: 2, tags: { title: "Commentary" } }),
        1
      )
    ).toBe("Commentary · AAC 2.0");
    expect(audioRenditionName(track({ codec_name: "truehd", channels: 8 }), 2)).toBe(
      "Audio 3 · TrueHD 7.1"
    );
  });

  it("maps hwaccel names and defaults to software", () => {
    expect(hwAccelArgs(undefined).video).toContain("libx264");
    expect(hwAccelArgs("bogus").video).toContain("libx264");
    expect(hwAccelArgs("nvenc").video).toContain("h264_nvenc");
    expect(hwAccelArgs("vaapi").pre[0]).toBe("-vaapi_device");
  });

  it("only serves the session's own playlist and segment names", () => {
    for (const name of [
      "index.m3u8",
      "v.m3u8",
      "a0.m3u8",
      "s1.m3u8",
      "0.m3u8",
      "0_00001.ts",
      "2_00000.ts",
      "s0_12.vtt"
    ]) {
      expect(isServableFile(name), name).toBe(true);
    }
    for (const name of [
      "../index.m3u8",
      "..",
      "0_1.ts/../../x",
      "other.m3u8",
      "s0.r1.vtt",
      "seg00001.ts",
      "x.ts"
    ]) {
      expect(isServableFile(name), name).toBe(false);
    }
  });
});
