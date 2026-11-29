// Resumable chunked uploads to the Nuvio Web server (tus-like protocol):
//   POST /api/uploads            → { uploadId, chunkSize, offset }
//   PATCH /api/uploads/:id       Upload-Offset + raw chunk (≤ chunkSize)
//   POST /api/uploads/:id/complete
// Progress survives reloads: the uploadId is remembered per file fingerprint
// so a retry asks the server for its offset and continues from there.

const RESUME_KEY = "nuvioWebUploadSessions";
const MAX_RETRIES = 6;

function readResumeMap() {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(RESUME_KEY) || "{}") || {};
  } catch (_) {
    return {};
  }
}

function writeResumeMap(map) {
  try {
    globalThis.localStorage?.setItem(RESUME_KEY, JSON.stringify(map));
  } catch (_) {
    // Quota or private mode: resume info is best-effort.
  }
}

export function fileFingerprint(file) {
  return `${file.name}|${file.size}|${file.lastModified || 0}`;
}

async function requestJson(url, init = {}) {
  const response = await fetch(url, { credentials: "include", cache: "no-store", ...init });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (_) {
    data = null;
  }
  if (!response.ok) {
    const message = data?.message || data?.error || `${response.status} ${response.statusText}`;
    const error = new Error(message);
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener?.(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason || new DOMException("Aborted", "AbortError"));
      },
      { once: true }
    );
  });
}

function sendChunk(uploadId, offset, blob, { signal, onProgress }) {
  // XHR for upload progress events; fetch has none for request bodies.
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PATCH", `/api/uploads/${encodeURIComponent(uploadId)}`, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader("Content-Type", "application/offset+octet-stream");
    xhr.setRequestHeader("Upload-Offset", String(offset));
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(offset + event.loaded);
    };
    xhr.onload = () => {
      if (xhr.status === 204 || xhr.status === 200) {
        resolve(Number(xhr.getResponseHeader("Upload-Offset") || offset + blob.size));
        return;
      }
      let data = null;
      try {
        data = JSON.parse(xhr.responseText || "null");
      } catch (_) {
        data = null;
      }
      const error = new Error(data?.message || data?.error || `Upload failed (${xhr.status})`);
      error.status = xhr.status;
      error.data = data;
      reject(error);
    };
    xhr.onerror = () =>
      reject(Object.assign(new Error("Network error during upload"), { status: 0 }));
    xhr.onabort = () => reject(new DOMException("Aborted", "AbortError"));
    signal?.addEventListener?.("abort", () => xhr.abort(), { once: true });
    xhr.send(blob);
  });
}

export async function uploadFile(
  file,
  { collectionId = null, title = "", signal, onProgress } = {}
) {
  const fingerprint = fileFingerprint(file);
  const resumeMap = readResumeMap();
  let session = null;

  if (resumeMap[fingerprint]) {
    try {
      const existing = await requestJson(
        `/api/uploads/${encodeURIComponent(resumeMap[fingerprint])}`,
        { signal }
      );
      if (existing?.status === "uploading" && Number(existing.size) === file.size) {
        session = {
          uploadId: existing.uploadId,
          chunkSize: Number(existing.chunkSize) || 0,
          offset: Number(existing.offset) || 0
        };
      }
    } catch (_) {
      session = null;
    }
  }

  if (!session) {
    const created = await requestJson("/api/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: file.name,
        size: file.size,
        type: file.type || "",
        lastModified: file.lastModified || null,
        collectionId: collectionId || null
      }),
      signal
    });
    session = {
      uploadId: created.uploadId,
      chunkSize: Number(created.chunkSize) || 40 * 1024 * 1024,
      offset: Number(created.offset) || 0
    };
    resumeMap[fingerprint] = session.uploadId;
    writeResumeMap(resumeMap);
  }
  if (!session.chunkSize) {
    session.chunkSize = 40 * 1024 * 1024;
  }

  let retries = 0;
  while (session.offset < file.size) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const end = Math.min(file.size, session.offset + session.chunkSize);
    const blob = file.slice(session.offset, end);
    try {
      session.offset = await sendChunk(session.uploadId, session.offset, blob, {
        signal,
        onProgress
      });
      onProgress?.(session.offset);
      retries = 0;
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      if (error?.status === 409 && Number.isFinite(Number(error.data?.offset))) {
        session.offset = Number(error.data.offset);
        continue;
      }
      if (error?.status === 404 || error?.status === 410) {
        // The server forgot this upload: start over with a fresh session.
        delete resumeMap[fingerprint];
        writeResumeMap(resumeMap);
        throw Object.assign(new Error("Upload session expired, please retry"), { status: 410 });
      }
      retries += 1;
      if (retries > MAX_RETRIES || (error?.status >= 400 && error?.status < 500)) throw error;
      await delay(Math.min(30000, 1000 * 2 ** retries), signal);
    }
  }

  const completed = await requestJson(
    `/api/uploads/${encodeURIComponent(session.uploadId)}/complete`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: title || undefined, collectionId: collectionId || null }),
      signal
    }
  );
  delete resumeMap[fingerprint];
  writeResumeMap(resumeMap);
  return completed?.video || completed;
}

// Serial queue with per-item progress; the screen renders `items`.
export class UploadQueue {
  constructor({ onChange } = {}) {
    this.items = [];
    this.onChange = onChange || (() => {});
    this.running = false;
  }

  add(files, { collectionId = null } = {}) {
    for (const file of files) {
      this.items.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        file,
        name: file.name,
        size: file.size,
        collectionId,
        status: "queued",
        sent: 0,
        error: null,
        video: null,
        controller: null
      });
    }
    this.onChange(this.items);
    void this.pump();
  }

  cancel(id) {
    const item = this.items.find((entry) => entry.id === id);
    if (!item) return;
    if (item.status === "uploading") {
      item.controller?.abort();
    } else if (item.status === "queued") {
      item.status = "cancelled";
    }
    this.onChange(this.items);
  }

  retry(id) {
    const item = this.items.find((entry) => entry.id === id);
    if (!item || !["failed", "cancelled"].includes(item.status)) return;
    item.status = "queued";
    item.error = null;
    item.sent = 0;
    this.onChange(this.items);
    void this.pump();
  }

  remove(id) {
    this.items = this.items.filter((entry) => entry.id !== id || entry.status === "uploading");
    this.onChange(this.items);
  }

  clearFinished() {
    this.items = this.items.filter((entry) => !["done", "cancelled"].includes(entry.status));
    this.onChange(this.items);
  }

  get active() {
    return this.items.some((entry) => entry.status === "uploading" || entry.status === "queued");
  }

  async pump() {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        const next = this.items.find((entry) => entry.status === "queued");
        if (!next) break;
        next.status = "uploading";
        next.controller = new AbortController();
        this.onChange(this.items);
        try {
          next.video = await uploadFile(next.file, {
            collectionId: next.collectionId,
            signal: next.controller.signal,
            onProgress: (sent) => {
              next.sent = Math.min(next.size, sent);
              this.onChange(this.items);
            }
          });
          next.sent = next.size;
          next.status = "done";
        } catch (error) {
          next.status = error?.name === "AbortError" ? "cancelled" : "failed";
          next.error = error?.name === "AbortError" ? null : error?.message || String(error);
        } finally {
          next.controller = null;
          this.onChange(this.items);
        }
      }
    } finally {
      this.running = false;
    }
  }
}
