import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  convertAssToVtt,
  convertSrtToVtt,
  decodeSubtitleBytes,
  toWebVtt
} from "../src/lib/subtitles.js";
import { buildTestApp, startLocalServer } from "./helpers.js";

const SRT =
  "1\r\n00:00:01,000 --> 00:00:04,500\r\nHello <i>there</i>\r\n\r\n2\r\n01:02,250 --> 01:05,000\r\nSecond line\r\nwith two rows\r\n\r\n";

describe("convertSrtToVtt", () => {
  it("rewrites timings and prefixes the header", () => {
    const vtt = convertSrtToVtt(SRT);
    expect(vtt.startsWith("WEBVTT\n\n")).toBe(true);
    expect(vtt).toContain("00:00:01.000 --> 00:00:04.500\nHello <i>there</i>");
    expect(vtt).toContain("00:01:02.250 --> 00:01:05.000\nSecond line\nwith two rows");
    expect(vtt).not.toContain("\r");
  });

  it("passes WebVTT through and handles empty input", () => {
    expect(convertSrtToVtt("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nx\n")).toBe(
      "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nx\n"
    );
    expect(convertSrtToVtt("")).toBe("WEBVTT\n\n");
  });

  it("strips a BOM", () => {
    expect(convertSrtToVtt("﻿1\n00:00:01,000 --> 00:00:02,000\nx\n")).toBe(
      "WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\nx\n"
    );
  });
});

describe("convertAssToVtt", () => {
  it("converts Dialogue lines and strips overrides", () => {
    const ass = [
      "[Script Info]",
      "Title: x",
      "",
      "[Events]",
      "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
      "Dialogue: 0,0:00:05.20,0:00:07.00,Default,,0,0,0,,{\\an8}First\\Nsecond, with comma",
      "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Earlier"
    ].join("\n");
    const vtt = convertAssToVtt(ass);
    expect(vtt).toBe(
      "WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\nEarlier\n\n2\n00:00:05.200 --> 00:00:07.000\nFirst\nsecond, with comma\n\n"
    );
    expect(toWebVtt(ass)).toBe(vtt);
  });
});

describe("decodeSubtitleBytes", () => {
  it("decodes utf-8 and falls back to windows-1252", () => {
    expect(decodeSubtitleBytes(new TextEncoder().encode("café"))).toBe("café");
    expect(
      decodeSubtitleBytes(Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x93, 0x71, 0x94]))
    ).toBe("café “q”");
    expect(decodeSubtitleBytes(Uint8Array.from([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00]))).toBe("hi");
  });
});

describe("GET /subtitles.vtt", () => {
  let harness: Awaited<ReturnType<typeof buildTestApp>>;
  let source: Awaited<ReturnType<typeof startLocalServer>>;

  beforeAll(async () => {
    source = await startLocalServer((request, response) => {
      if (request.url === "/latin1.srt") {
        response.writeHead(200, { "content-type": "application/octet-stream" });
        response.end(
          Buffer.concat([
            Buffer.from("1\n00:00:01,000 --> 00:00:02,000\ncaf", "utf8"),
            Buffer.from([0xe9, 0x0a])
          ])
        );
        return;
      }
      if (request.url === "/missing.srt") {
        response.writeHead(404);
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      response.end(SRT);
    });
    harness = await buildTestApp({ ALLOW_PRIVATE_TARGETS: "true" });
  });
  afterAll(async () => {
    await harness.close();
    await source.close();
  });

  it("converts SRT to VTT with the text/vtt content type", async () => {
    const response = await harness.app.inject({
      url: `/subtitles.vtt?from=${encodeURIComponent(`${source.url}/sub.srt`)}`,
      headers: { cookie: harness.cookie }
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("text/vtt; charset=utf-8");
    expect(response.body.startsWith("WEBVTT\n\n")).toBe(true);
    expect(response.body).toContain("00:00:01.000 --> 00:00:04.500");
  });

  it("decodes windows-1252 sources", async () => {
    const response = await harness.app.inject({
      url: `/subtitles.vtt?from=${encodeURIComponent(`${source.url}/latin1.srt`)}`,
      headers: { cookie: harness.cookie }
    });
    expect(response.body).toContain("café");
  });

  it("maps upstream failures and blocked targets", async () => {
    const missing = await harness.app.inject({
      url: `/subtitles.vtt?from=${encodeURIComponent(`${source.url}/missing.srt`)}`,
      headers: { cookie: harness.cookie }
    });
    expect(missing.statusCode).toBe(502);
    const noSession = await harness.app.inject({
      url: `/subtitles.vtt?from=${encodeURIComponent(`${source.url}/sub.srt`)}`
    });
    expect(noSession.statusCode).toBe(401);
    const empty = await harness.app.inject({
      url: "/subtitles.vtt",
      headers: { cookie: harness.cookie }
    });
    expect(empty.statusCode).toBe(400);
  });
});

describe("GET /subtitles.vtt egress", () => {
  it("rejects private targets when ALLOW_PRIVATE_TARGETS is off", async () => {
    const harness = await buildTestApp();
    try {
      const response = await harness.app.inject({
        url: `/subtitles.vtt?from=${encodeURIComponent("http://192.168.0.5/sub.srt")}`,
        headers: { cookie: harness.cookie }
      });
      expect(response.statusCode).toBe(403);
    } finally {
      await harness.close();
    }
  });
});
