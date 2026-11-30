// Pure helpers for the on-demand HLS session: the master playlist, the
// uniform VOD media playlists the server writes itself (ffmpeg's own
// playlists only cover the segments of the current run), and WebVTT cue
// slicing for subtitle renditions. No I/O here so everything is unit-testable.

export interface MasterVideo {
  /** HLS CODECS value, e.g. avc1.640028. */
  codecs: string;
  width: number | null;
  height: number | null;
  /** Rough peak bandwidth in bit/s (single variant: only informative). */
  bandwidth: number;
  /** Media playlist file name. */
  uri: string;
}

export interface MasterAudio {
  name: string;
  language: string | null;
  channels: number;
  isDefault: boolean;
  uri: string;
}

export interface MasterSubtitle {
  name: string;
  language: string | null;
  isDefault: boolean;
  forced: boolean;
  uri: string;
}

export interface MasterPlaylistInput {
  video: MasterVideo | null;
  /** Audio renditions; the first default one is marked DEFAULT=YES. */
  audio: MasterAudio[];
  subtitles: MasterSubtitle[];
  /** When there is no video, the first audio rendition is the main variant. */
  audioOnlyUri?: string | null;
}

const AUDIO_CODECS = "mp4a.40.2";

function quote(value: string): string {
  return `"${String(value).replace(/["\r\n]/g, " ")}"`;
}

function yesNo(value: boolean): string {
  return value ? "YES" : "NO";
}

export function buildMasterPlaylist(input: MasterPlaylistInput): string {
  const lines = ["#EXTM3U", "#EXT-X-VERSION:6", "#EXT-X-INDEPENDENT-SEGMENTS"];
  const hasAudioGroup = input.video !== null && input.audio.length > 0;
  if (hasAudioGroup) {
    // Exactly one rendition is DEFAULT: the first flagged one, else the first.
    const flagged = input.audio.findIndex((track) => track.isDefault);
    const defaultIndex = flagged >= 0 ? flagged : 0;
    input.audio.forEach((track, index) => {
      const isDefault = index === defaultIndex;
      const attrs = [
        "TYPE=AUDIO",
        `GROUP-ID=${quote("aud")}`,
        `NAME=${quote(track.name)}`,
        `DEFAULT=${yesNo(isDefault)}`,
        "AUTOSELECT=YES",
        ...(track.language ? [`LANGUAGE=${quote(track.language)}`] : []),
        `CHANNELS=${quote(String(track.channels))}`,
        `URI=${quote(track.uri)}`
      ];
      lines.push(`#EXT-X-MEDIA:${attrs.join(",")}`);
    });
  }
  input.subtitles.forEach((track) => {
    const attrs = [
      "TYPE=SUBTITLES",
      `GROUP-ID=${quote("sub")}`,
      `NAME=${quote(track.name)}`,
      `DEFAULT=${yesNo(track.isDefault)}`,
      "AUTOSELECT=YES",
      `FORCED=${yesNo(track.forced)}`,
      ...(track.language ? [`LANGUAGE=${quote(track.language)}`] : []),
      `URI=${quote(track.uri)}`
    ];
    lines.push(`#EXT-X-MEDIA:${attrs.join(",")}`);
  });
  if (input.video) {
    const codecs = [input.video.codecs, ...(input.audio.length ? [AUDIO_CODECS] : [])];
    const attrs = [
      `BANDWIDTH=${Math.max(1, Math.round(input.video.bandwidth))}`,
      `CODECS=${quote(codecs.join(","))}`,
      ...(input.video.width && input.video.height
        ? [`RESOLUTION=${input.video.width}x${input.video.height}`]
        : []),
      ...(hasAudioGroup ? [`AUDIO=${quote("aud")}`] : []),
      ...(input.subtitles.length ? [`SUBTITLES=${quote("sub")}`] : [])
    ];
    lines.push(`#EXT-X-STREAM-INF:${attrs.join(",")}`, input.video.uri);
  } else if (input.audioOnlyUri) {
    const attrs = [
      "BANDWIDTH=256000",
      `CODECS=${quote(AUDIO_CODECS)}`,
      ...(input.subtitles.length ? [`SUBTITLES=${quote("sub")}`] : [])
    ];
    lines.push(`#EXT-X-STREAM-INF:${attrs.join(",")}`, input.audioOnlyUri);
  }
  return `${lines.join("\n")}\n`;
}

export function segmentCount(durationMs: number, segmentSeconds: number): number {
  const seconds = Math.max(0, durationMs / 1000);
  return Math.max(1, Math.ceil(seconds / segmentSeconds));
}

export interface MediaPlaylistInput {
  durationMs: number;
  /** Segment start times in seconds, ascending, boundaries[0] === 0. */
  boundaries: number[];
  /** Every segment starts on a keyframe. */
  independent?: boolean;
  /** File name for segment k (relative to the playlist). */
  uri: (k: number) => string;
}

/** Segment k's length in seconds. */
export function segmentLength(boundaries: number[], durationMs: number, k: number): number {
  const start = boundaries[k] ?? 0;
  const end = k + 1 < boundaries.length ? boundaries[k + 1] : durationMs / 1000;
  return Math.max(0.001, end - start);
}

/** A complete VOD playlist whose segments follow the planned boundaries. */
export function buildMediaPlaylist(input: MediaPlaylistInput): string {
  const { durationMs, boundaries, independent = true } = input;
  const lengths = boundaries.map((_, k) => segmentLength(boundaries, durationMs, k));
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:6",
    `#EXT-X-TARGETDURATION:${Math.ceil(Math.max(1, ...lengths))}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    ...(independent ? ["#EXT-X-INDEPENDENT-SEGMENTS"] : [])
  ];
  lengths.forEach((length, k) => {
    lines.push(`#EXTINF:${length.toFixed(3)},`, input.uri(k));
  });
  lines.push("#EXT-X-ENDLIST");
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// WebVTT

export interface VttCue {
  start: number;
  end: number;
  /** Cue settings after the arrow (position, line…), may be empty. */
  settings: string;
  text: string;
}

const TIMING = /^(\d{1,2}:)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/;

export function parseVttTime(value: string): number | null {
  const match = TIMING.exec(String(value || "").trim());
  if (!match) return null;
  const hours = match[1] ? Number(match[1].slice(0, -1)) : 0;
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const millis = Number(match[4].padEnd(3, "0"));
  return hours * 3600 + minutes * 60 + seconds + millis / 1000;
}

export function formatVttTime(seconds: number): string {
  const total = Math.max(0, seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = Math.floor(total % 60);
  const millis = Math.round((total - Math.floor(total)) * 1000);
  const pad = (value: number, width: number) => String(value).padStart(width, "0");
  return `${pad(hours, 2)}:${pad(minutes, 2)}:${pad(secs, 2)}.${pad(millis === 1000 ? 999 : millis, 3)}`;
}

/** Parses a WebVTT document into cues; header, NOTE and STYLE blocks are skipped. */
export function parseVtt(text: string): VttCue[] {
  const cues: VttCue[] = [];
  const blocks = String(text || "")
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block
      .split("\n")
      .filter((line, index, all) => !(index === all.length - 1 && !line));
    if (!lines.length) continue;
    let timingIndex = lines.findIndex((line) => line.includes("-->"));
    if (timingIndex < 0) continue;
    const [startText, rest = ""] = lines[timingIndex].split("-->");
    const [endText, ...settingParts] = rest.trim().split(/\s+/);
    const start = parseVttTime(startText);
    const end = parseVttTime(endText || "");
    if (start === null || end === null) continue;
    const cueText = lines.slice(timingIndex + 1).join("\n");
    cues.push({ start, end, settings: settingParts.join(" ").trim(), text: cueText });
    timingIndex = -1;
  }
  return cues;
}

/** Deduplicates cues from several extraction runs; later runs win. */
export function mergeCues(runs: VttCue[][]): VttCue[] {
  const byKey = new Map<string, VttCue>();
  for (const cues of runs) {
    for (const cue of cues) {
      byKey.set(`${cue.start.toFixed(3)}|${cue.end.toFixed(3)}|${cue.text}`, cue);
    }
  }
  return [...byKey.values()].sort((a, b) => a.start - b.start || a.end - b.end);
}

/** A WebVTT segment holding every cue that overlaps [from, to). */
export function sliceVtt(cues: VttCue[], from: number, to: number): string {
  const lines = ["WEBVTT", "X-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000", ""];
  for (const cue of cues) {
    if (cue.end <= from || cue.start >= to) continue;
    const timing = `${formatVttTime(cue.start)} --> ${formatVttTime(cue.end)}${cue.settings ? ` ${cue.settings}` : ""}`;
    lines.push(timing, cue.text, "");
  }
  return `${lines.join("\n")}\n`;
}
