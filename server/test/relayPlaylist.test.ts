import { describe, expect, it } from "vitest";
import {
  buildMasterPlaylist,
  buildMediaPlaylist,
  formatVttTime,
  mergeCues,
  parseVtt,
  parseVttTime,
  segmentCount,
  segmentLength,
  sliceVtt
} from "../src/lib/relayPlaylist.js";
import { planBoundaries } from "../src/lib/relayKeyframes.js";

describe("master playlist", () => {
  it("lists audio and subtitle renditions and one video variant", () => {
    const master = buildMasterPlaylist({
      video: {
        codecs: "avc1.640029",
        width: 1920,
        height: 1080,
        bandwidth: 8_000_000,
        uri: "v.m3u8"
      },
      audio: [
        {
          name: "English · EAC3 5.1",
          language: "eng",
          channels: 2,
          isDefault: false,
          uri: "a0.m3u8"
        },
        { name: "French · AAC 2.0", language: "fre", channels: 2, isDefault: true, uri: "a1.m3u8" }
      ],
      subtitles: [
        {
          name: "English (forced)",
          language: "eng",
          isDefault: false,
          forced: true,
          uri: "s0.m3u8"
        }
      ]
    });
    const lines = master.trim().split("\n");
    expect(lines[0]).toBe("#EXTM3U");
    expect(lines).toContain(
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English · EAC3 5.1",DEFAULT=NO,AUTOSELECT=YES,LANGUAGE="eng",CHANNELS="2",URI="a0.m3u8"'
    );
    expect(lines).toContain(
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="French · AAC 2.0",DEFAULT=YES,AUTOSELECT=YES,LANGUAGE="fre",CHANNELS="2",URI="a1.m3u8"'
    );
    expect(lines).toContain(
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",NAME="English (forced)",DEFAULT=NO,AUTOSELECT=YES,FORCED=YES,LANGUAGE="eng",URI="s0.m3u8"'
    );
    expect(lines.at(-2)).toBe(
      '#EXT-X-STREAM-INF:BANDWIDTH=8000000,CODECS="avc1.640029,mp4a.40.2",RESOLUTION=1920x1080,AUDIO="aud",SUBTITLES="sub"'
    );
    expect(lines.at(-1)).toBe("v.m3u8");
  });

  it("marks the first audio track default when none is flagged, and handles audio-only", () => {
    const master = buildMasterPlaylist({
      video: { codecs: "avc1.640029", width: null, height: null, bandwidth: 1, uri: "v.m3u8" },
      audio: [
        { name: "A", language: null, channels: 2, isDefault: false, uri: "a0.m3u8" },
        { name: "B", language: null, channels: 2, isDefault: false, uri: "a1.m3u8" }
      ],
      subtitles: []
    });
    expect(master).toContain('NAME="A",DEFAULT=YES');
    expect(master).toContain('NAME="B",DEFAULT=NO');
    expect(master).not.toContain("RESOLUTION");
    expect(master).not.toContain("SUBTITLES=");

    const audioOnly = buildMasterPlaylist({
      video: null,
      audio: [{ name: "A", language: null, channels: 2, isDefault: true, uri: "a0.m3u8" }],
      subtitles: [],
      audioOnlyUri: "a0.m3u8"
    });
    expect(audioOnly).not.toContain("#EXT-X-MEDIA");
    expect(audioOnly).toContain('#EXT-X-STREAM-INF:BANDWIDTH=256000,CODECS="mp4a.40.2"\na0.m3u8');
  });

  it("strips quotes and newlines from names", () => {
    const master = buildMasterPlaylist({
      video: { codecs: "avc1", width: null, height: null, bandwidth: 1, uri: "v.m3u8" },
      audio: [
        { name: 'Evil",URI="x\n#EXT', language: null, channels: 2, isDefault: true, uri: "a0.m3u8" }
      ],
      subtitles: []
    });
    expect(master).toContain('NAME="Evil ,URI= x #EXT"');
    expect(master.split("\n").filter((line) => line.startsWith("#EXT-X-MEDIA")).length).toBe(1);
  });
});

describe("media playlist", () => {
  it("plans boundaries on the uniform grid or on keyframes", () => {
    expect(planBoundaries(10, 4, null)).toEqual([0, 4, 8]);
    expect(planBoundaries(8, 4, null)).toEqual([0, 4]);
    expect(planBoundaries(0.1, 4, null)).toEqual([0]);
    // Keyframes every 2.78 s: cut on the first keyframe at least 4 s after the last cut.
    expect(planBoundaries(20, 4, [0, 2.78, 5.56, 8.34, 11.12, 13.9, 16.68, 19.46])).toEqual([
      0, 5.56, 11.12, 16.68
    ]);
    // Long GOPs: segments are as long as the GOP.
    expect(planBoundaries(30, 4, [0, 10.4, 20.8])).toEqual([0, 10.4, 20.8]);
    expect(segmentLength([0, 10.4, 20.8], 30_000, 1)).toBeCloseTo(10.4);
    expect(segmentLength([0, 10.4, 20.8], 30_000, 2)).toBeCloseTo(9.2);
  });

  it("covers the duration with uniform segments and a shorter last one", () => {
    expect(segmentCount(10_000, 4)).toBe(3);
    expect(segmentCount(8_000, 4)).toBe(2);
    expect(segmentCount(100, 4)).toBe(1);
    const playlist = buildMediaPlaylist({
      durationMs: 10_000,
      boundaries: planBoundaries(10, 4, null),
      uri: (k) => `0_${k}.ts`
    });
    expect(playlist).toBe(
      [
        "#EXTM3U",
        "#EXT-X-VERSION:6",
        "#EXT-X-TARGETDURATION:4",
        "#EXT-X-MEDIA-SEQUENCE:0",
        "#EXT-X-PLAYLIST-TYPE:VOD",
        "#EXT-X-INDEPENDENT-SEGMENTS",
        "#EXTINF:4.000,",
        "0_0.ts",
        "#EXTINF:4.000,",
        "0_1.ts",
        "#EXTINF:2.000,",
        "0_2.ts",
        "#EXT-X-ENDLIST",
        ""
      ].join("\n")
    );
    const keyframeCut = buildMediaPlaylist({
      durationMs: 30_000,
      boundaries: [0, 10.4, 20.8],
      independent: false,
      uri: (k) => `0_${k}.ts`
    });
    expect(keyframeCut).toContain("#EXT-X-TARGETDURATION:11");
    expect(keyframeCut).not.toContain("INDEPENDENT");
    expect(keyframeCut).toContain(
      "#EXTINF:10.400,\n0_0.ts\n#EXTINF:10.400,\n0_1.ts\n#EXTINF:9.200,\n0_2.ts"
    );
  });
});

describe("webvtt slicing", () => {
  const sample = [
    "WEBVTT",
    "",
    "NOTE a comment",
    "",
    "1",
    "00:00:01.000 --> 00:00:03.500 line:90%",
    "Hello",
    "there",
    "",
    "00:05.000 --> 00:09.250",
    "<i>World</i>",
    "",
    "01:00:00.000 --> 01:00:02.000",
    "Late",
    ""
  ].join("\n");

  it("parses times and cues", () => {
    expect(parseVttTime("00:00:01.000")).toBe(1);
    expect(parseVttTime("05:09.250")).toBe(309.25);
    expect(parseVttTime("1:02:03,5")).toBe(3723.5);
    expect(parseVttTime("nope")).toBeNull();
    expect(formatVttTime(3723.5)).toBe("01:02:03.500");
    expect(formatVttTime(0)).toBe("00:00:00.000");
    const cues = parseVtt(sample);
    expect(cues).toEqual([
      { start: 1, end: 3.5, settings: "line:90%", text: "Hello\nthere" },
      { start: 5, end: 9.25, settings: "", text: "<i>World</i>" },
      { start: 3600, end: 3602, settings: "", text: "Late" }
    ]);
  });

  it("slices the cues overlapping a segment window", () => {
    const cues = parseVtt(sample);
    expect(sliceVtt(cues, 0, 4)).toBe(
      "WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000\n\n00:00:01.000 --> 00:00:03.500 line:90%\nHello\nthere\n\n"
    );
    expect(sliceVtt(cues, 4, 8)).toContain("<i>World</i>");
    expect(sliceVtt(cues, 8, 12)).toContain("<i>World</i>");
    expect(sliceVtt(cues, 12, 16)).toBe("WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000\n\n");
  });

  it("merges cues from several runs without duplicates", () => {
    const first = parseVtt(sample);
    const second = parseVtt(
      "WEBVTT\n\n00:05.000 --> 00:09.250\n<i>World</i>\n\n00:20.000 --> 00:21.000\nNew\n"
    );
    const merged = mergeCues([first, second]);
    expect(merged.map((cue) => cue.text)).toEqual(["Hello\nthere", "<i>World</i>", "New", "Late"]);
  });
});
