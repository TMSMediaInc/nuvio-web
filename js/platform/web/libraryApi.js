// Client for the Nuvio Web library API (uploads, videos, collections, jobs).
// Same origin, session cookie, JSON in/out.

async function request(path, { method = "GET", body, signal } = {}) {
  const init = { method, credentials: "include", cache: "no-store", signal, headers: {} };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await fetch(path, init);
  if (response.status === 204) {
    return null;
  }
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (_) {
    data = null;
  }
  if (!response.ok) {
    const error = new Error(
      data?.message || data?.error || `${response.status} ${response.statusText}`
    );
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

export const LibraryApi = {
  overview: () => request("/api/library/overview"),
  listVideos: ({ collection = "all", status = "all", q = "", limit = 200, offset = 0 } = {}) => {
    const params = new URLSearchParams({
      collection,
      status,
      limit: String(limit),
      offset: String(offset)
    });
    if (q) params.set("q", q);
    return request(`/api/library/videos?${params.toString()}`);
  },
  getVideo: (id) => request(`/api/library/videos/${encodeURIComponent(id)}`),
  updateVideo: (id, patch) =>
    request(`/api/library/videos/${encodeURIComponent(id)}`, { method: "PATCH", body: patch }),
  deleteVideo: (id) =>
    request(`/api/library/videos/${encodeURIComponent(id)}`, { method: "DELETE" }),
  reconvertVideo: (id) =>
    request(`/api/library/videos/${encodeURIComponent(id)}/reconvert`, {
      method: "POST",
      body: {}
    }),
  listCollections: () => request("/api/library/collections"),
  createCollection: (body) => request("/api/library/collections", { method: "POST", body }),
  updateCollection: (id, patch) =>
    request(`/api/library/collections/${encodeURIComponent(id)}`, { method: "PATCH", body: patch }),
  deleteCollection: (id) =>
    request(`/api/library/collections/${encodeURIComponent(id)}`, { method: "DELETE" }),
  addToCollection: (collectionId, videoId) =>
    request(
      `/api/library/collections/${encodeURIComponent(collectionId)}/videos/${encodeURIComponent(videoId)}`,
      { method: "PUT", body: {} }
    ),
  removeFromCollection: (collectionId, videoId) =>
    request(
      `/api/library/collections/${encodeURIComponent(collectionId)}/videos/${encodeURIComponent(videoId)}`,
      { method: "DELETE" }
    ),
  jobs: () => request("/api/library/jobs")
};

export function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (value <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let index = 0;
  let amount = value;
  while (amount >= 1024 && index < units.length - 1) {
    amount /= 1024;
    index += 1;
  }
  return `${amount.toFixed(index >= 2 ? 1 : 0)} ${units[index]}`;
}

export function formatDuration(ms) {
  const total = Math.max(0, Math.round(Number(ms || 0) / 1000));
  if (!total) return "";
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
    : `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function formatDate(ms) {
  if (!ms) return "";
  try {
    return new Date(Number(ms)).toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric"
    });
  } catch (_) {
    return "";
  }
}
