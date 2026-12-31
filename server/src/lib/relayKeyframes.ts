// Keyframe positions of a remote MKV or MP4, read from the container index
// with a few HTTP range requests (never the whole file). The HLS session
// cuts copied video exactly on those keyframes, so the playlist it writes
// before transcoding matches the segments ffmpeg produces and seeks land
// where the player asked.
//
//   MKV  SeekHead → Cues (CueTime per CuePoint, filtered to the video track)
//   MP4  moov → video trak → stbl (stts + stss + ctts, elst offset)
//
// Returns null when the file has no usable index; the session then falls
// back to time-based cuts.
import type { Response as UndiciResponse } from "undici";
import { safeFetch, type EgressOptions } from "./egress.js";

export interface KeyframeIndex {
  /** Keyframe presentation times in seconds, ascending, starting at the first one. */
  times: number[];
  /** Every sample is a keyframe (MP4 without stss): any cut point works. */
  allKeyframes: boolean;
  source: "matroska-cues" | "mp4-stss";
}

export interface ReadKeyframesOptions extends EgressOptions {
  headers?: Record<string, string>;
  /** Total bytes the reader may download (default 64 MiB). */
  maxBytes?: number;
}

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const HEAD_READ = 256 * 1024;

// ---------------------------------------------------------------------------
// Range reader

class RangeReader {
  private used = 0;
  /** Total file size when the origin reports it. */
  size: number | null = null;

  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
    private readonly egress: EgressOptions,
    private readonly maxBytes: number
  ) {}

  async read(start: number, length: number): Promise<Buffer> {
    if (length <= 0) return Buffer.alloc(0);
    if (this.used + length > this.maxBytes) throw new Error("keyframe index too large");
    const response = await safeFetch(
      this.url,
      {
        headers: {
          ...this.headers,
          range: `bytes=${start}-${start + length - 1}`,
          "accept-encoding": "identity"
        }
      },
      this.egress
    );
    if (response.status === 206) {
      const total = /\/(\d+)$/.exec(response.headers.get("content-range") || "");
      if (total) this.size = Number(total[1]);
    } else if (response.status === 200 && start === 0) {
      const declared = Number(response.headers.get("content-length") || 0);
      if (declared > 0) this.size = declared;
    } else {
      await response.body?.cancel().catch(() => null);
      throw new Error(`range request answered ${response.status}`);
    }
    // A 200 means the origin ignored Range: take the prefix we need and stop.
    const buffer = await readPrefix(response, length);
    this.used += buffer.length;
    return buffer;
  }
}

async function readPrefix(response: UndiciResponse, length: number): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (total < length) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => null);
    reader.releaseLock();
  }
  return Buffer.concat(chunks).subarray(0, length);
}

// ---------------------------------------------------------------------------
// EBML / Matroska

const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_SEEKHEAD = 0x114d9b74;
const ID_SEEK = 0x4dbb;
const ID_SEEKID = 0x53ab;
const ID_SEEKPOSITION = 0x53ac;
const ID_INFO = 0x1549a966;
const ID_TIMESTAMPSCALE = 0x2ad7b1;
const ID_TRACKS = 0x1654ae6b;
const ID_TRACKENTRY = 0xae;
const ID_TRACKNUMBER = 0xd7;
const ID_TRACKTYPE = 0x83;
const ID_CUES = 0x1c53bb6b;
const ID_CUEPOINT = 0xbb;
const ID_CUETIME = 0xb3;
const ID_CUETRACKPOSITIONS = 0xb7;
const ID_CUETRACK = 0xf7;
const ID_CLUSTER = 0x1f43b675;

interface EbmlElement {
  id: number;
  /** Offset of the element's data within the buffer. */
  start: number;
  /** End offset (exclusive); for unknown sizes the buffer end. */
  end: number;
  unknownSize: boolean;
  /** Bytes of ID + size header. */
  headerLength: number;
}

function readVint(
  buffer: Buffer,
  offset: number,
  keepMarker: boolean
): { value: number; length: number; unknown: boolean } | null {
  if (offset >= buffer.length) return null;
  const first = buffer[offset];
  let length = 1;
  while (length <= 8 && !(first & (0x80 >> (length - 1)))) length += 1;
  if (length > 8 || offset + length > buffer.length) return null;
  let value = keepMarker ? first : first & (0xff >> length);
  let allOnes = (first & (0xff >> length)) === 0xff >> length;
  for (let index = 1; index < length; index += 1) {
    const byte = buffer[offset + index];
    value = value * 256 + byte;
    if (byte !== 0xff) allOnes = false;
  }
  return { value, length, unknown: !keepMarker && allOnes };
}

function readElement(buffer: Buffer, offset: number, limit: number): EbmlElement | null {
  const id = readVint(buffer, offset, true);
  if (!id) return null;
  const size = readVint(buffer, offset + id.length, false);
  if (!size) return null;
  const start = offset + id.length + size.length;
  return {
    id: id.value,
    start,
    end: size.unknown ? limit : Math.min(limit, start + size.value),
    unknownSize: size.unknown,
    headerLength: id.length + size.length
  };
}

function* elements(buffer: Buffer, start: number, end: number): Generator<EbmlElement> {
  let offset = start;
  while (offset < end) {
    const element = readElement(buffer, offset, end);
    if (!element) return;
    yield element;
    if (element.unknownSize) return;
    offset = element.end;
  }
}

function uintValue(buffer: Buffer, element: EbmlElement): number {
  let value = 0;
  for (let offset = element.start; offset < element.end; offset += 1)
    value = value * 256 + buffer[offset];
  return value;
}

async function readMatroskaKeyframes(reader: RangeReader): Promise<KeyframeIndex | null> {
  const head = await reader.read(0, HEAD_READ);
  const ebml = readElement(head, 0, head.length);
  if (!ebml || ebml.id !== ID_EBML) return null;
  const segment = readElement(head, ebml.end, head.length);
  if (!segment || segment.id !== ID_SEGMENT) return null;
  const segmentDataOffset = segment.start;

  let timestampScale = 1_000_000;
  let videoTrack: number | null = null;
  let cuesPosition: number | null = null;
  let cuesBuffer: { buffer: Buffer; element: EbmlElement } | null = null;

  for (const child of elements(head, segment.start, head.length)) {
    if (child.id === ID_CLUSTER) break;
    if (child.end > head.length && child.id !== ID_CUES) {
      // Truncated by the head read: only Cues matter past this point.
      if (child.id === ID_INFO || child.id === ID_TRACKS || child.id === ID_SEEKHEAD) break;
      continue;
    }
    if (child.id === ID_SEEKHEAD) {
      for (const seek of elements(head, child.start, child.end)) {
        if (seek.id !== ID_SEEK) continue;
        let seekId = 0;
        let position = -1;
        for (const field of elements(head, seek.start, seek.end)) {
          if (field.id === ID_SEEKID) seekId = uintValue(head, field);
          if (field.id === ID_SEEKPOSITION) position = uintValue(head, field);
        }
        if (seekId === ID_CUES && position >= 0) cuesPosition = segmentDataOffset + position;
      }
    } else if (child.id === ID_INFO) {
      for (const field of elements(head, child.start, child.end)) {
        if (field.id === ID_TIMESTAMPSCALE) timestampScale = uintValue(head, field);
      }
    } else if (child.id === ID_TRACKS) {
      for (const entry of elements(head, child.start, child.end)) {
        if (entry.id !== ID_TRACKENTRY) continue;
        let number: number | null = null;
        let type: number | null = null;
        for (const field of elements(head, entry.start, entry.end)) {
          if (field.id === ID_TRACKNUMBER) number = uintValue(head, field);
          if (field.id === ID_TRACKTYPE) type = uintValue(head, field);
        }
        if (type === 1 && videoTrack === null && number !== null) videoTrack = number;
      }
    } else if (child.id === ID_CUES && child.end <= head.length) {
      cuesBuffer = { buffer: head, element: child };
    }
  }

  if (!cuesBuffer) {
    if (cuesPosition === null) return null;
    const header = await reader.read(cuesPosition, 16);
    const element = readElement(header, 0, Number.MAX_SAFE_INTEGER);
    if (!element || element.id !== ID_CUES || element.unknownSize) return null;
    const size = element.end - element.start;
    const body = await reader.read(cuesPosition + element.headerLength, size);
    cuesBuffer = {
      buffer: body,
      element: { id: ID_CUES, start: 0, end: body.length, unknownSize: false, headerLength: 0 }
    };
  }

  const times: number[] = [];
  const { buffer, element } = cuesBuffer;
  for (const point of elements(buffer, element.start, element.end)) {
    if (point.id !== ID_CUEPOINT) continue;
    let time: number | null = null;
    let forVideo = videoTrack === null;
    for (const field of elements(buffer, point.start, point.end)) {
      if (field.id === ID_CUETIME) time = uintValue(buffer, field);
      if (field.id === ID_CUETRACKPOSITIONS) {
        for (const position of elements(buffer, field.start, field.end)) {
          if (position.id === ID_CUETRACK && uintValue(buffer, position) === videoTrack)
            forVideo = true;
        }
      }
    }
    if (time !== null && forVideo) times.push((time * timestampScale) / 1e9);
  }
  if (!times.length) return null;
  times.sort((a, b) => a - b);
  return { times: dedupe(times), allKeyframes: false, source: "matroska-cues" };
}

// ---------------------------------------------------------------------------
// MP4

function boxType(buffer: Buffer, offset: number): string {
  return buffer.toString("latin1", offset + 4, offset + 8);
}

interface Box {
  type: string;
  start: number;
  end: number;
  headerLength: number;
}

function* boxes(buffer: Buffer, start: number, end: number): Generator<Box> {
  let offset = start;
  while (offset + 8 <= end) {
    let size = buffer.readUInt32BE(offset);
    let headerLength = 8;
    if (size === 1) {
      if (offset + 16 > end) return;
      size = Number(buffer.readBigUInt64BE(offset + 8));
      headerLength = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < headerLength) return;
    yield {
      type: boxType(buffer, offset),
      start: offset + headerLength,
      end: Math.min(end, offset + size),
      headerLength
    };
    offset += size;
  }
}

function findBox(buffer: Buffer, start: number, end: number, type: string): Box | null {
  for (const box of boxes(buffer, start, end)) if (box.type === type) return box;
  return null;
}

async function readMp4Keyframes(reader: RangeReader): Promise<KeyframeIndex | null> {
  // Walk the top-level boxes with one small read each until moov turns up.
  let offset = 0;
  let moov: { offset: number; size: number } | null = null;
  for (let hop = 0; hop < 32; hop += 1) {
    const header = await reader.read(offset, 16);
    if (header.length < 8) return null;
    let size = header.readUInt32BE(0);
    const type = boxType(header, 0);
    if (size === 1 && header.length >= 16) size = Number(header.readBigUInt64BE(8));
    if (size === 0) size = (reader.size ?? 0) - offset;
    if (type === "moov") {
      moov = { offset, size };
      break;
    }
    if (size < 8) return null;
    offset += size;
    if (reader.size !== null && offset >= reader.size) return null;
  }
  if (!moov) return null;
  const buffer = await reader.read(moov.offset, moov.size);
  const root = findBox(buffer, 0, buffer.length, "moov");
  if (!root) return null;

  for (const trak of boxes(buffer, root.start, root.end)) {
    if (trak.type !== "trak") continue;
    const mdia = findBox(buffer, trak.start, trak.end, "mdia");
    if (!mdia) continue;
    const hdlr = findBox(buffer, mdia.start, mdia.end, "hdlr");
    if (!hdlr || buffer.toString("latin1", hdlr.start + 8, hdlr.start + 12) !== "vide") continue;
    const mdhd = findBox(buffer, mdia.start, mdia.end, "mdhd");
    if (!mdhd) continue;
    const mdhdVersion = buffer[mdhd.start];
    const timescale = buffer.readUInt32BE(mdhd.start + (mdhdVersion === 1 ? 20 : 12));
    if (!timescale) continue;
    const minf = findBox(buffer, mdia.start, mdia.end, "minf");
    const stbl = minf ? findBox(buffer, minf.start, minf.end, "stbl") : null;
    if (!stbl) continue;
    const stts = findBox(buffer, stbl.start, stbl.end, "stts");
    if (!stts) continue;
    const stss = findBox(buffer, stbl.start, stbl.end, "stss");
    const ctts = findBox(buffer, stbl.start, stbl.end, "ctts");
    const edts = findBox(buffer, trak.start, trak.end, "edts");
    const elst = edts ? findBox(buffer, edts.start, edts.end, "elst") : null;

    let editOffset = 0;
    if (elst) {
      const version = buffer[elst.start];
      const count = buffer.readUInt32BE(elst.start + 4);
      if (count >= 1) {
        const mediaTime =
          version === 1
            ? Number(buffer.readBigInt64BE(elst.start + 16))
            : buffer.readInt32BE(elst.start + 12);
        if (mediaTime > 0) editOffset = mediaTime;
      }
    }

    if (!stss) return { times: [], allKeyframes: true, source: "mp4-stss" };

    // Decode times of every sample from stts.
    const sttsCount = buffer.readUInt32BE(stts.start + 4);
    const dts: number[] = [];
    let time = 0;
    for (let entry = 0; entry < sttsCount; entry += 1) {
      const base = stts.start + 8 + entry * 8;
      const count = buffer.readUInt32BE(base);
      const delta = buffer.readUInt32BE(base + 4);
      for (let sample = 0; sample < count; sample += 1) {
        dts.push(time);
        time += delta;
      }
    }
    // Composition offsets (pts = dts + offset), expanded per sample.
    let cts: number[] | null = null;
    if (ctts) {
      cts = [];
      const version = buffer[ctts.start];
      const count = buffer.readUInt32BE(ctts.start + 4);
      for (let entry = 0; entry < count; entry += 1) {
        const base = ctts.start + 8 + entry * 8;
        const sampleCount = buffer.readUInt32BE(base);
        const offset = version === 1 ? buffer.readInt32BE(base + 4) : buffer.readUInt32BE(base + 4);
        for (let sample = 0; sample < sampleCount; sample += 1) cts.push(offset);
      }
    }
    const syncCount = buffer.readUInt32BE(stss.start + 4);
    const times: number[] = [];
    for (let entry = 0; entry < syncCount; entry += 1) {
      const sampleNumber = buffer.readUInt32BE(stss.start + 8 + entry * 4) - 1;
      if (sampleNumber < 0 || sampleNumber >= dts.length) continue;
      const pts = dts[sampleNumber] + (cts?.[sampleNumber] ?? 0) - editOffset;
      times.push(Math.max(0, pts / timescale));
    }
    if (!times.length) return null;
    times.sort((a, b) => a - b);
    return { times: dedupe(times), allKeyframes: false, source: "mp4-stss" };
  }
  return null;
}

function dedupe(sorted: number[]): number[] {
  const out: number[] = [];
  for (const value of sorted) {
    if (!out.length || value - out[out.length - 1] > 0.0005) out.push(value);
  }
  return out;
}

// ---------------------------------------------------------------------------

export interface ReadKeyframesInput {
  url: string;
  container: string | null;
}

/** Reads the keyframe index of an MKV/WebM or MP4/MOV; null when unavailable. */
export async function readKeyframes(
  { url, container }: ReadKeyframesInput,
  options: ReadKeyframesOptions = {}
): Promise<KeyframeIndex | null> {
  const reader = new RangeReader(
    url,
    options.headers || {},
    {
      allowPrivate: options.allowPrivate,
      timeoutMs: options.timeoutMs,
      maxRedirects: options.maxRedirects
    },
    options.maxBytes ?? DEFAULT_MAX_BYTES
  );
  try {
    if (container === "matroska" || container === "webm")
      return await readMatroskaKeyframes(reader);
    if (container === "mp4" || container === "mov" || container === "m4v")
      return await readMp4Keyframes(reader);
  } catch (_) {
    return null;
  }
  return null;
}

/**
 * Segment start times for a session: every `segmentSeconds` or more, each on
 * a keyframe when the index is known, always beginning at 0.
 */
export function planBoundaries(
  durationSeconds: number,
  segmentSeconds: number,
  keyframes: number[] | null
): number[] {
  const boundaries = [0];
  if (!keyframes || !keyframes.length) {
    for (let t = segmentSeconds; t < durationSeconds - 0.01; t += segmentSeconds)
      boundaries.push(t);
    return boundaries;
  }
  let last = 0;
  for (const time of keyframes) {
    if (time >= durationSeconds - 0.01) break;
    if (time - last >= segmentSeconds - 0.001) {
      boundaries.push(time);
      last = time;
    }
  }
  return boundaries;
}
