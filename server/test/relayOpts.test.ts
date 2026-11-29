import { describe, expect, it } from "vitest";
import {
  MAX_RELAY_HEADERS,
  RelayOptsError,
  buildRelayUrl,
  looksLikePlaylist,
  parseRelayOpts,
  parseRelayRequest,
  rewritePlaylist,
  splitRelayUrl,
  withRelayMode
} from "../src/lib/relayOpts.js";

// Mirrors js/platform/web/webPlaybackProxy.js buildWebRelayUrl so the server
// parser is tested against exactly what the client produces.
function clientBuildRelayUrl(
  baseUrl: string,
  sourceUrl: string,
  headers: Record<string, string> = {},
  traceId: string | null = null
) {
  const source = new URL(sourceUrl);
  const options = new URLSearchParams();
  options.set("d", `${source.protocol}//${source.host}`);
  if (/^[0-9a-f]{32}$/.test(traceId || "")) options.set("nuvioTrace", traceId as string);
  Object.entries(headers).forEach(([key, value]) => {
    options.append("h", `${key}:${encodeURIComponent(value)}`);
  });
  return `${baseUrl}/${options.toString()}${source.pathname || "/"}${source.search}`;
}

const TRACE = "0123456789abcdef0123456789abcdef";

describe("relay opts parsing", () => {
  it("reconstructs the source url and decodes headers the client encoded", () => {
    const source = "https://cdn.example.com:8443/videos/a%20b/movie.mkv?token=x%2Fy&e=1";
    const headers = {
      Referer: "https://embed.example.org/play?id=7&d=https://evil.example/&h=X:y",
      "User-Agent": "Mozilla/5.0 (Nuvio) Chrome/120",
      Origin: "https://embed.example.org"
    };
    const url = clientBuildRelayUrl("/relay", source, headers, TRACE);
    const parsed = parseRelayRequest(url);
    expect(parsed.sourceUrl).toBe(source);
    expect(parsed.opts.origin).toBe("https://cdn.example.com:8443");
    expect(parsed.opts.traceId).toBe(TRACE);
    expect(parsed.opts.report).toBe(false);
    expect(parsed.opts.headers).toEqual(headers);
    expect(parsed.pathAndQuery).toBe("/videos/a%20b/movie.mkv?token=x%2Fy&e=1");
  });

  it("keeps the path and query byte-for-byte (no re-encoding)", () => {
    const url = clientBuildRelayUrl("/relay", "http://host.example/a/b%2Fc.mp4?x=%26y&z=+1");
    const parsed = parseRelayRequest(url);
    expect(parsed.sourceUrl).toBe("http://host.example/a/b%2Fc.mp4?x=%26y&z=+1");
  });

  it("works with a relay prefix other than /relay", () => {
    const url = clientBuildRelayUrl("/relay/probe", "https://host.example/x.mp4", { "X-A": "1" });
    const parsed = parseRelayRequest(url, "/relay/probe");
    expect(parsed.sourceUrl).toBe("https://host.example/x.mp4");
    expect(parsed.opts.headers).toEqual({ "X-A": "1" });
    // Under the bare /relay prefix the segment "probe" is not a valid opts string.
    expect(() => parseRelayRequest(url)).toThrow(RelayOptsError);
  });

  it("rejects the opts segment 'probe' when parsed under /relay (no d=)", () => {
    expect(() => parseRelayOpts("probe")).toThrow(RelayOptsError);
  });

  it("parses a redirect report request", () => {
    const parsed = parseRelayRequest(`/relay/nuvioReport=1&nuvioTrace=${TRACE}/`);
    expect(parsed.opts.report).toBe(true);
    expect(parsed.opts.traceId).toBe(TRACE);
    expect(parsed.sourceUrl).toBe("");
  });

  it("ignores malformed trace ids", () => {
    const url = clientBuildRelayUrl("/relay", "https://host.example/x.mp4");
    const parsed = parseRelayRequest(url.replace("d=", "nuvioTrace=zzz&d="));
    expect(parsed.opts.traceId).toBeNull();
  });

  it("rejects non-http destinations, credentials and non-origin destinations", () => {
    expect(() => parseRelayOpts("d=file%3A%2F%2F%2Fetc")).toThrow(RelayOptsError);
    expect(() => parseRelayOpts("d=ftp%3A%2F%2Fhost")).toThrow(RelayOptsError);
    expect(() => parseRelayOpts(`d=${encodeURIComponent("https://user:pw@host.example")}`)).toThrow(
      RelayOptsError
    );
    expect(() => parseRelayOpts(`d=${encodeURIComponent("https://host.example/path")}`)).toThrow(
      RelayOptsError
    );
    expect(() => parseRelayOpts("")).toThrow(RelayOptsError);
    expect(() => parseRelayOpts("h=X%3A1")).toThrow(/missing destination/);
  });

  it("drops hop-by-hop and cookie headers, caps count and size", () => {
    const base = `d=${encodeURIComponent("https://host.example")}`;
    const parsed = parseRelayOpts(`${base}&h=Cookie%3Asecret&h=Host%3Aevil&h=X-Ok%3A1`);
    expect(parsed.headers).toEqual({ "X-Ok": "1" });
    const many = Array.from({ length: MAX_RELAY_HEADERS + 1 }, (_, i) => `h=X-${i}%3A1`).join("&");
    expect(() => parseRelayOpts(`${base}&${many}`)).toThrow(/too many/);
    const big = encodeURIComponent(encodeURIComponent("v".repeat(5000)));
    expect(() => parseRelayOpts(`${base}&h=X-Big%3A${big}`)).toThrow(/too long/);
    expect(() => parseRelayOpts(`${base}&h=Bad%20Name%3A1`)).toThrow(/header name/);
    expect(() =>
      parseRelayOpts(`${base}&h=X-Crlf%3A${encodeURIComponent(encodeURIComponent("a\r\nb"))}`)
    ).toThrow(/header value/);
  });

  it("splits raw urls without a path", () => {
    expect(splitRelayUrl("/relay/d%3Dx")).toEqual({ rawOpts: "d%3Dx", pathAndQuery: "/" });
    expect(splitRelayUrl("/relay/d%3Dx?q=1")).toEqual({ rawOpts: "d%3Dx", pathAndQuery: "/?q=1" });
    expect(splitRelayUrl("/other/x")).toBeNull();
  });

  it("round-trips nuvioMode", () => {
    const raw = `d=${encodeURIComponent("https://host.example")}&h=X%3A1`;
    const withMode = withRelayMode(raw, "remux");
    expect(parseRelayOpts(withMode).mode).toBe("remux");
    expect(parseRelayOpts(withMode).headers).toEqual({ X: "1" });
    expect(parseRelayOpts(withRelayMode(withMode, null)).mode).toBeNull();
  });
});

describe("m3u8 rewriting", () => {
  const opts = parseRelayOpts(
    clientBuildRelayUrl(
      "",
      "https://cdn.example.com/live/master.m3u8",
      { Referer: "https://embed.example/?a=1&d=2" },
      TRACE
    )
      .slice(1)
      .split("/")[0]
  );

  it("rewrites relative, root-relative and absolute uris through the relay", () => {
    const playlist = [
      "#EXTM3U",
      "#EXT-X-VERSION:6",
      "#EXT-X-TARGETDURATION:4",
      '#EXT-X-MAP:URI="init.mp4"',
      '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.net/k?id=1",IV=0x00',
      "#EXTINF:4.0,",
      "seg1.ts",
      "#EXTINF:4.0,",
      "/abs/seg2.ts?tok=1",
      "#EXTINF:4.0,",
      "https://other.example.org/seg3.ts",
      "#EXT-X-ENDLIST"
    ].join("\n");
    const out = rewritePlaylist(playlist, "https://cdn.example.com/live/1080p/index.m3u8", opts);
    const lines = out.split("\n");
    expect(lines[0]).toBe("#EXTM3U");
    expect(lines[6]).toMatch(/^\/relay\/d=https%3A%2F%2Fcdn\.example\.com&/);
    expect(lines[6]).toMatch(/\/live\/1080p\/seg1\.ts$/);
    expect(lines[8]).toMatch(/\/abs\/seg2\.ts\?tok=1$/);
    expect(lines[10]).toMatch(/^\/relay\/d=https%3A%2F%2Fother\.example\.org&.*\/seg3\.ts$/);
    expect(lines[3]).toMatch(
      /^#EXT-X-MAP:URI="\/relay\/d=https%3A%2F%2Fcdn\.example\.com&.*\/live\/1080p\/init\.mp4"$/
    );
    expect(lines[4]).toMatch(
      /^#EXT-X-KEY:METHOD=AES-128,URI="\/relay\/d=https%3A%2F%2Fkeys\.example\.net&.*\/k\?id=1",IV=0x00$/
    );
    // Headers and trace survive on every rewritten line and still parse.
    for (const line of [lines[6], lines[8], lines[10]]) {
      const parsed = parseRelayRequest(line);
      expect(parsed.opts.headers).toEqual({ Referer: "https://embed.example/?a=1&d=2" });
      expect(parsed.opts.traceId).toBe(TRACE);
    }
    expect(parseRelayRequest(lines[10]).sourceUrl).toBe("https://other.example.org/seg3.ts");
    expect(parseRelayRequest(lines[8]).sourceUrl).toBe("https://cdn.example.com/abs/seg2.ts?tok=1");
  });

  it("rewrites master playlists (variants + alternate media)", () => {
    const master = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",URI="audio/en.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1000000,AUDIO="a"',
      "720p/index.m3u8"
    ].join("\n");
    const out = rewritePlaylist(master, "https://cdn.example.com/live/master.m3u8", opts).split(
      "\n"
    );
    expect(out[1]).toContain('URI="/relay/d=https%3A%2F%2Fcdn.example.com&');
    expect(out[1]).toContain('/live/audio/en.m3u8"');
    expect(out[2]).toBe('#EXT-X-STREAM-INF:BANDWIDTH=1000000,AUDIO="a"');
    expect(parseRelayRequest(out[3]).sourceUrl).toBe(
      "https://cdn.example.com/live/720p/index.m3u8"
    );
  });

  it("leaves comments, blank lines and data uris alone", () => {
    const text = '#EXTM3U\n\n#EXT-X-KEY:METHOD=AES-128,URI="data:text/plain;base64,AAAA"\n';
    expect(rewritePlaylist(text, "https://cdn.example.com/x.m3u8", opts)).toBe(
      text.replace(/\r?\n/g, "\n")
    );
  });

  it("detects playlists by content type or extension", () => {
    expect(looksLikePlaylist("application/vnd.apple.mpegurl", "https://x/y")).toBe(true);
    expect(looksLikePlaylist("application/x-mpegURL; charset=utf-8", "https://x/y")).toBe(true);
    expect(looksLikePlaylist("application/octet-stream", "https://x/y/index.m3u8?tok=1")).toBe(
      true
    );
    expect(looksLikePlaylist("video/mp4", "https://x/y.mp4")).toBe(false);
  });

  it("buildRelayUrl keeps options and swaps the destination", () => {
    const url = buildRelayUrl(opts, "http://seg.example:8080/p/q.ts?r=1");
    const parsed = parseRelayRequest(url);
    expect(parsed.opts.origin).toBe("http://seg.example:8080");
    expect(parsed.sourceUrl).toBe("http://seg.example:8080/p/q.ts?r=1");
    expect(parsed.opts.traceId).toBe(TRACE);
  });
});
