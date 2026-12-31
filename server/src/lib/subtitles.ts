// Subtitle decoding and conversion for GET /subtitles.vtt. The browser
// <track> element only plays WebVTT, so SRT (and the common ASS/SSA case) are
// converted here; VTT passes through untouched apart from newline cleanup.

// Strict UTF-8 first; most non-UTF-8 subtitle files on the open web are
// windows-1252 (or ISO-8859-1, a subset of it). A UTF-16 BOM wins over both.
export function decodeSubtitleBytes(bytes: Uint8Array): string {
  if (bytes.length >= 2) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      return new TextDecoder("utf-16le").decode(bytes.subarray(2));
    }
    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      // Swap to little-endian: small-ICU Node builds lack a utf-16be decoder.
      const swapped = Buffer.from(bytes.subarray(2));
      for (let index = 0; index + 1 < swapped.length; index += 2) {
        const high = swapped[index];
        swapped[index] = swapped[index + 1];
        swapped[index + 1] = high;
      }
      return new TextDecoder("utf-16le").decode(swapped);
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch (_) {
    return decodeWindows1252(bytes);
  }
}

// 0x80–0x9F of windows-1252 (Node without full ICU aliases "windows-1252" to
// ISO-8859-1, which would turn curly quotes and dashes into C1 controls).
const WINDOWS_1252_HIGH = [
  0x20ac, 0x81, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039,
  0x0152, 0x8d, 0x017d, 0x8f, 0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc,
  0x2122, 0x0161, 0x203a, 0x0153, 0x9d, 0x017e, 0x0178
];

export function decodeWindows1252(bytes: Uint8Array): string {
  let out = "";
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index];
    out += String.fromCharCode(
      byte >= 0x80 && byte <= 0x9f ? WINDOWS_1252_HIGH[byte - 0x80] : byte
    );
  }
  return out;
}

function normalizeNewlines(text: string): string {
  return String(text || "")
    .replace(/^﻿/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}

export function isWebVtt(text: string): boolean {
  return /^﻿?\s*WEBVTT/i.test(String(text || ""));
}

export function isAss(text: string): boolean {
  return (
    /^﻿?\s*\[Script Info\]/i.test(String(text || "")) ||
    /^\s*\[Events\]\s*$/im.test(String(text || ""))
  );
}

// SRT timing: `HH:MM:SS,mmm --> HH:MM:SS,mmm`. Hours are optional in files
// written by some tools, and the millisecond separator is sometimes a period.
const SRT_TIMING =
  /^(\d{1,2}:)?(\d{1,2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}:)?(\d{1,2}):(\d{2})[,.](\d{1,3})(.*)$/;

function vttTime(
  hours: string | undefined,
  minutes: string,
  seconds: string,
  millis: string
): string {
  const h = String(Number(String(hours || "0").replace(":", ""))).padStart(2, "0");
  return `${h}:${minutes.padStart(2, "0")}:${seconds}.${millis.padEnd(3, "0").slice(0, 3)}`;
}

export function convertSrtToVtt(content: string): string {
  const raw = normalizeNewlines(content);
  if (!raw.trim()) return "WEBVTT\n\n";
  if (isWebVtt(raw)) return raw.endsWith("\n") ? raw : `${raw}\n`;
  const lines = raw.split("\n");
  const out: string[] = ["WEBVTT", ""];
  for (const line of lines) {
    const match = line.match(SRT_TIMING);
    if (match) {
      const [, h1, m1, s1, ms1, h2, m2, s2, ms2, rest] = match;
      out.push(
        `${vttTime(h1, m1, s1, ms1)} --> ${vttTime(h2, m2, s2, ms2)}${rest ? ` ${rest.trim()}` : ""}`
      );
    } else {
      // "&" is fine in WebVTT cue text, but a bare "<" that is not a tag
      // would be dropped by browsers; leave SRT's own <i>/<b>/<u> tags alone.
      out.push(line);
    }
  }
  const text = out.join("\n").replace(/\n{3,}/g, "\n\n");
  return text.endsWith("\n") ? text : `${text}\n`;
}

// ASS/SSA `Dialogue:` lines → VTT cues. Style overrides ({\...}) are dropped,
// \N and \n become line breaks, \h a space. Positioning is not preserved.
function assTime(value: string): string {
  const match = String(value || "")
    .trim()
    .match(/^(\d+):(\d{1,2}):(\d{1,2})[.:](\d{1,3})$/);
  if (!match) return "";
  const centis = match[4].padEnd(3, "0").slice(0, 3);
  return `${match[1].padStart(2, "0")}:${match[2].padStart(2, "0")}:${match[3].padStart(2, "0")}.${centis}`;
}

export function convertAssToVtt(content: string): string {
  const raw = normalizeNewlines(content);
  const lines = raw.split("\n");
  let inEvents = false;
  let format: string[] = [
    "layer",
    "start",
    "end",
    "style",
    "name",
    "marginl",
    "marginr",
    "marginv",
    "effect",
    "text"
  ];
  const cues: { start: string; end: string; text: string }[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[.*\]$/.test(trimmed)) {
      inEvents = /^\[events\]$/i.test(trimmed);
      continue;
    }
    if (!inEvents) continue;
    const formatMatch = trimmed.match(/^Format:\s*(.*)$/i);
    if (formatMatch) {
      format = formatMatch[1].split(",").map((field) => field.trim().toLowerCase());
      continue;
    }
    const dialogue = trimmed.match(/^Dialogue:\s*(.*)$/i);
    if (!dialogue) continue;
    const textIndex = format.indexOf("text");
    const fieldCount = textIndex >= 0 ? textIndex + 1 : format.length;
    const parts = dialogue[1].split(",");
    if (parts.length < fieldCount) continue;
    const fields = parts.slice(0, fieldCount - 1);
    const text = parts.slice(fieldCount - 1).join(",");
    const start = assTime(fields[format.indexOf("start")] || "");
    const end = assTime(fields[format.indexOf("end")] || "");
    if (!start || !end) continue;
    const cueText = text
      .replace(/\{[^}]*\}/g, "")
      .replace(/\\[Nn]/g, "\n")
      .replace(/\\h/g, " ")
      .trim();
    if (!cueText) continue;
    cues.push({ start, end, text: cueText });
  }
  cues.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  const out = ["WEBVTT", ""];
  cues.forEach((cue, index) => {
    out.push(String(index + 1), `${cue.start} --> ${cue.end}`, cue.text, "");
  });
  return `${out.join("\n")}\n`;
}

export function toWebVtt(content: string): string {
  const text = normalizeNewlines(content);
  if (isWebVtt(text)) return text.endsWith("\n") ? text : `${text}\n`;
  if (isAss(text)) return convertAssToVtt(text);
  return convertSrtToVtt(text);
}
