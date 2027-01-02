// First look at a stream: one small request that follows the add-on's redirects and reads the first
// bytes. Everything after it (ffprobe, the keyframe index, ffmpeg) opens the address it found, so a
// link that is slow to resolve, or may only be opened a few times a minute, is resolved once.
import { safeFetch, type EgressOptions } from "./egress.js";

export type SourceKind = "matroska" | "mp4" | "playlist" | "page" | "other";

export interface OpenedSource {
  /** Where the redirects ended. */
  url: string;
  headers: Record<string, string>;
  kind: SourceKind;
  /** Why this cannot be a playable video, in words for the viewer. */
  problem: string | null;
}

const HEAD_BYTES = 4096;
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);

export function sniff(head: Buffer, contentType: string | null): SourceKind {
  if (head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3) return "matroska";
  if (head.length >= 8 && /^(ftyp|moov|moof|styp)$/.test(head.toString("latin1", 4, 8))) return "mp4";
  const text = head.toString("utf8").replace(/^\ufeff/, "").trimStart();
  if (text.startsWith("#EXTM3U")) return "playlist";
  if (/^<(!doctype|html|head|body|h1)/i.test(text)) return "page";
  if (/^[{[]/.test(text) && /json/i.test(contentType || "")) return "page";
  return "other";
}

export function describeStatus(status: number): string {
  if (status === 404 || status === 410) return "This source is no longer available. Try another one.";
  if (status === 401 || status === 403 || status === 451)
    return "This source refused to play. Its link may have expired. Try another one.";
  if (status === 429) return "This source is limiting requests. Wait a minute or try another one.";
  return `This source is not working right now (error ${status}). Try another one.`;
}

/** Hosts often turn away programs; they see the viewer's own browser, as in direct playback. */
export function withUserAgent(
  headers: Record<string, string>,
  userAgent: string | undefined
): Record<string, string> {
  if (!userAgent || Object.keys(headers).some((name) => name.toLowerCase() === "user-agent")) return headers;
  return { ...headers, "User-Agent": userAgent };
}

async function readHead(body: ReadableStream<Uint8Array> | null): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < HEAD_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await reader.cancel().catch(() => null);
  return Buffer.concat(chunks).subarray(0, HEAD_BYTES);
}

export async function openSource(
  url: string,
  headers: Record<string, string>,
  egress: EgressOptions,
  retryDelayMs = 1500
): Promise<OpenedSource> {
  for (let attempt = 0; ; attempt += 1) {
    const last = attempt === 2;
    try {
      const response = await safeFetch(
        url,
        { headers: { ...headers, range: `bytes=0-${HEAD_BYTES - 1}`, "accept-encoding": "identity" } },
        egress
      );
      if (!response.ok) {
        await response.body?.cancel().catch(() => null);
        if (RETRY_STATUS.has(response.status) && !last) {
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs * (attempt + 1)));
          continue;
        }
        return { url, headers, kind: "other", problem: describeStatus(response.status) };
      }
      const head = await readHead(response.body as ReadableStream<Uint8Array> | null);
      const kind = sniff(head, response.headers.get("content-type"));
      const finalUrl = response.url || url;
      const sameOrigin = new URL(finalUrl).origin === new URL(url).origin;
      return {
        url: finalUrl,
        headers: sameOrigin
          ? headers
          : Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() !== "authorization")),
        kind,
        problem: kind === "page" ? "This source sent a web page instead of a video. Try another one." : null
      };
    } catch (_) {
      if (last) return { url, headers, kind: "other", problem: "This source could not be reached. Try another one." };
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
}
