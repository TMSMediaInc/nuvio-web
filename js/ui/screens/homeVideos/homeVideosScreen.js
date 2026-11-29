// Home Videos (web target only): upload clips, sort them into albums, edit
// details, download originals and delete. Talks to the Nuvio Web server's
// library API; the videos themselves reach every other screen through the
// built-in Home Videos add-on.
import { I18n } from "../../../i18n/index.js";
import { ScreenUtils } from "../../navigation/screen.js";
import { Router } from "../../navigation/routerState.js";
import { NuvioDialog } from "../../components/nuvioDialog.js";
import { renderLegacySidebar, bindRootSidebarEvents } from "../../components/sidebarNavigation.js";
import {
  LibraryApi,
  formatBytes,
  formatDate,
  formatDuration
} from "../../../platform/web/libraryApi.js";
import { UploadQueue } from "../../../platform/web/uploadClient.js";
import { getWebConfig } from "../../../platform/web/webConfig.js";

const ADDON_ID = "tv.nuvio.homevideos";
const POLL_INTERVAL_MS = 4000;
const SEARCH_DEBOUNCE_MS = 250;

function t(key, fallback = key, params = {}) {
  return I18n.t(key, params, { fallback });
}

function escapeHtml(value = "") {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function toDateInputValue(ms) {
  if (!ms) return "";
  const date = new Date(Number(ms));
  if (!Number.isFinite(date.getTime())) return "";
  return date.toISOString().slice(0, 10);
}

function fromDateInputValue(value) {
  if (!value) return null;
  const parsed = Date.parse(`${value}T12:00:00`);
  return Number.isFinite(parsed) ? parsed : null;
}

function isEditable(target) {
  const tag = String(target?.tagName || "").toUpperCase();
  return (
    tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(target?.isContentEditable)
  );
}

export const HomeVideosScreen = {
  async mount() {
    this.container = document.getElementById("homeVideos");
    if (!this.container) {
      this.container = document.createElement("div");
      this.container.id = "homeVideos";
      this.container.className = "screen";
      document.getElementById("app")?.appendChild(this.container);
    }
    ScreenUtils.show(this.container);

    this.videos = [];
    this.collections = [];
    this.overview = null;
    this.total = 0;
    this.filter = this.filter || "all";
    this.statusFilter = this.statusFilter || "all";
    this.query = "";
    this.error = "";
    this.panel = null; // { type: "video"|"videoEdit"|"collectionForm", ... }
    this.focusKey = null;
    this.uploadCollectionId = this.uploadCollectionId || "";
    this.uploads =
      this.uploads ||
      new UploadQueue({
        onChange: (items) => {
          this.renderUploads();
          // A finished upload creates a new video on the server: fetch it right
          // away instead of waiting for the next poll (which only runs while
          // something is already known to be processing).
          const finished = items.filter((item) => item.status === "done").length;
          if (finished !== this.finishedUploads) {
            this.finishedUploads = finished;
            this.reload({ quiet: true }).then(() => this.schedulePolling());
            return;
          }
          this.schedulePolling();
        }
      });
    this.finishedUploads = this.uploads.items.filter((item) => item.status === "done").length;

    this.boundClick = this.onClick.bind(this);
    this.boundChange = this.onChange.bind(this);
    this.boundInput = this.onInput.bind(this);
    this.boundSubmit = this.onSubmit.bind(this);
    this.boundDrag = this.onDrag.bind(this);
    this.container.addEventListener("click", this.boundClick);
    this.container.addEventListener("change", this.boundChange);
    this.container.addEventListener("input", this.boundInput);
    this.container.addEventListener("submit", this.boundSubmit);
    for (const type of ["dragenter", "dragover", "dragleave", "drop"]) {
      this.container.addEventListener(type, this.boundDrag);
    }

    this.renderShell();
    await this.reload({ initial: true });
    this.schedulePolling();
  },

  cleanup() {
    this.stopPolling();
    clearTimeout(this.searchTimer);
    this.container?.removeEventListener("click", this.boundClick);
    this.container?.removeEventListener("change", this.boundChange);
    this.container?.removeEventListener("input", this.boundInput);
    this.container?.removeEventListener("submit", this.boundSubmit);
    for (const type of ["dragenter", "dragover", "dragleave", "drop"]) {
      this.container?.removeEventListener(type, this.boundDrag);
    }
    this.panel = null;
    ScreenUtils.hide(this.container);
  },

  // ---- data ----------------------------------------------------------------

  async reload({ initial = false, quiet = false } = {}) {
    try {
      const [overview, collectionsResult, videosResult] = await Promise.all([
        LibraryApi.overview().catch(() => null),
        LibraryApi.listCollections(),
        LibraryApi.listVideos({ collection: this.filter, status: this.statusFilter, q: this.query })
      ]);
      this.overview = overview;
      this.collections = collectionsResult?.collections || [];
      this.videos = videosResult?.videos || [];
      this.total = Number(videosResult?.total || this.videos.length);
      this.error = "";
      if (this.panel?.type === "video") {
        const fresh = this.videos.find((video) => video.id === this.panel.video.id);
        if (fresh) this.panel.video = fresh;
      }
    } catch (error) {
      this.error = error?.message || String(error);
    }
    this.render({ initial, quiet });
  },

  hasProcessing() {
    return this.videos.some((video) => video.status === "processing") || this.uploads.active;
  },

  schedulePolling() {
    this.stopPolling();
    if (!this.hasProcessing()) return;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      this.reload({ quiet: true }).then(() => this.schedulePolling());
    }, POLL_INTERVAL_MS);
  },

  stopPolling() {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  },

  builtInAddonBase() {
    const first =
      getWebConfig().builtInAddonUrls[0] ||
      `${globalThis.location?.origin || ""}/addon/manifest.json`;
    return first.replace(/\/manifest\.json$/i, "");
  },

  // ---- rendering -----------------------------------------------------------

  renderShell() {
    this.container.innerHTML = `
      <div class="home-shell hv-shell">
      ${renderLegacySidebar({ selectedRoute: "homeVideos", layout: {}, expanded: false })}
      <main class="hv-screen" data-hv-main>
        <header class="hv-header">
          <div>
            <h1>${escapeHtml(t("home_videos_title", "Home Videos"))}</h1>
            <p>${escapeHtml(t("home_videos_subtitle", "Upload clips, sort them into albums, and they show up on every screen."))}</p>
          </div>
          <div class="hv-overview" data-hv-overview></div>
        </header>
        <section class="hv-dropzone" data-hv-dropzone>
          <input type="file" class="hv-hidden-input" data-hv-file-input multiple accept="video/*,.mov,.mkv,.mp4,.m4v,.avi,.mts,.m2ts,.webm,.3gp" />
          <span>${escapeHtml(t("home_videos_drop_hint", "Drop videos here or"))}</span>
          <div class="hv-dropzone-controls">
            <button class="hv-btn is-primary focusable" data-action="chooseFiles" data-focus-key="chooseFiles">${escapeHtml(t("home_videos_choose_files", "Choose files"))}</button>
            <label class="hv-upload-meta">${escapeHtml(t("home_videos_upload_into", "Upload into"))}
              <select class="hv-select focusable" data-hv-upload-collection data-focus-key="uploadCollection"></select>
            </label>
          </div>
        </section>
        <div class="hv-uploads" data-hv-uploads></div>
        <h2 class="hv-section-title" data-hv-heading>${escapeHtml(t("home_videos_all", "All videos"))}</h2>
        <div class="hv-chips" data-hv-collections></div>
        <div class="hv-toolbar">
          <input type="search" class="hv-input focusable" data-hv-search data-focus-key="search" placeholder="${escapeHtml(t("home_videos_search", "Search videos"))}" />
          <select class="hv-select focusable" data-hv-status data-focus-key="status">
            <option value="all">${escapeHtml(t("home_videos_all", "All videos"))}</option>
            <option value="ready">${escapeHtml(t("home_videos_status_ready", "Ready"))}</option>
            <option value="processing">${escapeHtml(t("home_videos_status_processing", "Processing"))}</option>
            <option value="failed">${escapeHtml(t("home_videos_status_failed", "Conversion failed"))}</option>
          </select>
          <span class="hv-upload-meta" data-hv-count></span>
        </div>
        <div class="hv-error" data-hv-error hidden></div>
        <div class="hv-grid" data-hv-grid></div>
        <div class="hv-empty" data-hv-empty hidden>${escapeHtml(t("home_videos_empty", "No videos yet. Upload a clip to get started."))}</div>
      </main>
      </div>
      <div data-hv-panel></div>
    `;
    bindRootSidebarEvents(this.container, { currentRoute: "homeVideos" });
  },

  render({ initial = false, quiet = false } = {}) {
    const main = this.container.querySelector("[data-hv-main]");
    if (!main) return;
    const focused = this.container.querySelector(".focusable.focused");
    const focusKey = focused?.dataset?.focusKey || this.focusKey;
    const scrollTop = main.scrollTop;

    this.renderOverview();
    this.renderUploadCollectionSelect();
    this.renderUploads();
    this.renderCollections();
    this.renderGrid();
    this.renderPanel();

    const errorNode = this.container.querySelector("[data-hv-error]");
    errorNode.hidden = !this.error;
    errorNode.textContent = this.error || "";
    const countNode = this.container.querySelector("[data-hv-count]");
    countNode.textContent = t("home_videos_videos_count", "%1$s videos", [
      String(this.total)
    ]).replace("%1$s", String(this.total));

    ScreenUtils.indexFocusables(this.container);
    main.scrollTop = scrollTop;
    this.restoreFocus(focusKey, { initial, quiet });
  },

  restoreFocus(focusKey, { initial = false, quiet = false } = {}) {
    if (document.body.classList.contains("nuvio-modal-open")) return;
    if (quiet && isEditable(document.activeElement)) return;
    this.container
      .querySelectorAll(".focusable.focused")
      .forEach((node) => node.classList.remove("focused"));
    let target = null;
    if (this.panel) {
      target = this.container.querySelector("[data-hv-panel] .focusable");
      if (focusKey)
        target =
          this.container.querySelector(
            `[data-hv-panel] [data-focus-key="${CSS.escape(focusKey)}"]`
          ) || target;
    } else if (focusKey) {
      target = this.container.querySelector(
        `[data-hv-main] [data-focus-key="${CSS.escape(focusKey)}"]`
      );
    }
    if (!target && !quiet) {
      target =
        this.container.querySelector("[data-hv-grid] .focusable") ||
        this.container.querySelector("[data-hv-main] .focusable");
    }
    if (target) {
      target.classList.add("focused");
      if (!quiet || initial) target.focus?.({ preventScroll: true });
      this.focusKey = target.dataset.focusKey || null;
    }
  },

  renderOverview() {
    const node = this.container.querySelector("[data-hv-overview]");
    const overview = this.overview;
    if (!overview) {
      node.innerHTML = "";
      return;
    }
    const videos = overview.videos || {};
    const storage = overview.storage || {};
    node.innerHTML = `
      <span><strong>${Number(videos.ready || 0)}</strong>${escapeHtml(t("home_videos_status_ready", "Ready"))}</span>
      ${Number(videos.processing || 0) ? `<span><strong>${Number(videos.processing)}</strong>${escapeHtml(t("home_videos_status_processing", "Processing"))}</span>` : ""}
      ${Number(videos.failed || 0) ? `<span><strong>${Number(videos.failed)}</strong>${escapeHtml(t("home_videos_status_failed", "Conversion failed"))}</span>` : ""}
      ${storage.freeBytes != null ? `<span><strong>${escapeHtml(formatBytes(storage.freeBytes))}</strong>${escapeHtml(t("home_videos_storage_free", "free"))}</span>` : ""}
    `;
  },

  renderUploadCollectionSelect() {
    const select = this.container.querySelector("[data-hv-upload-collection]");
    const options = [
      `<option value="">${escapeHtml(t("home_videos_no_collection", "No album"))}</option>`
    ].concat(
      this.collections.map(
        (collection) =>
          `<option value="${escapeHtml(collection.id)}"${collection.id === this.uploadCollectionId ? " selected" : ""}>${escapeHtml(collection.title)}</option>`
      )
    );
    select.innerHTML = options.join("");
    select.value = this.collections.some((collection) => collection.id === this.uploadCollectionId)
      ? this.uploadCollectionId
      : "";
  },

  renderUploads() {
    const node = this.container?.querySelector("[data-hv-uploads]");
    if (!node) return;
    const items = this.uploads.items;
    if (!items.length) {
      node.innerHTML = "";
      return;
    }
    const focused = node.querySelector(".focusable.focused")?.dataset?.focusKey;
    const statusText = (item) => {
      if (item.status === "uploading")
        return `${escapeHtml(formatBytes(item.sent))} / ${escapeHtml(formatBytes(item.size))}`;
      if (item.status === "queued") return escapeHtml(t("home_videos_upload_queued", "Waiting"));
      if (item.status === "done") {
        const video = this.videos.find((entry) => entry.id === item.video?.id);
        if (video?.status === "ready") return escapeHtml(t("home_videos_upload_ready", "Ready"));
        if (video?.status === "failed")
          return escapeHtml(t("home_videos_status_failed", "Conversion failed"));
        return escapeHtml(t("home_videos_upload_done", "Uploaded, converting…"));
      }
      if (item.status === "failed")
        return `${escapeHtml(t("home_videos_upload_failed", "Upload failed"))}${item.error ? ` · ${escapeHtml(item.error)}` : ""}`;
      return escapeHtml(t("home_videos_upload_cancelled", "Cancelled"));
    };
    node.innerHTML = `
      ${items
        .map((item) => {
          const percent = item.size ? Math.min(100, Math.round((item.sent / item.size) * 100)) : 0;
          const canCancel = item.status === "uploading" || item.status === "queued";
          const canRetry = item.status === "failed" || item.status === "cancelled";
          return `
          <div class="hv-upload-row" data-upload-row="${escapeHtml(item.id)}">
            <div>
              <div class="hv-upload-name">${escapeHtml(item.name)}</div>
              <div class="hv-upload-meta">${statusText(item)}</div>
              ${item.status === "uploading" || item.status === "queued" ? `<div class="hv-progress"><span style="width:${percent}%"></span></div>` : ""}
            </div>
            <div>
              ${canCancel ? `<button class="hv-btn focusable" data-action="uploadCancel" data-upload="${escapeHtml(item.id)}" data-focus-key="upload:${escapeHtml(item.id)}">${escapeHtml(t("home_videos_cancel", "Cancel"))}</button>` : ""}
              ${canRetry ? `<button class="hv-btn focusable" data-action="uploadRetry" data-upload="${escapeHtml(item.id)}" data-focus-key="upload:${escapeHtml(item.id)}">${escapeHtml(t("home_videos_retry", "Retry"))}</button>` : ""}
              ${item.status === "done" ? `<button class="hv-btn focusable" data-action="uploadRemove" data-upload="${escapeHtml(item.id)}" data-focus-key="upload:${escapeHtml(item.id)}">${escapeHtml(t("home_videos_close", "Close"))}</button>` : ""}
            </div>
          </div>`;
        })
        .join("")}
      ${items.some((item) => ["done", "cancelled"].includes(item.status)) ? `<div><button class="hv-btn focusable" data-action="clearFinished" data-focus-key="clearFinished">${escapeHtml(t("home_videos_clear_finished", "Clear finished"))}</button></div>` : ""}
    `;
    ScreenUtils.indexFocusables(this.container);
    if (focused) {
      node.querySelector(`[data-focus-key="${CSS.escape(focused)}"]`)?.classList.add("focused");
    }
  },

  renderCollections() {
    const node = this.container.querySelector("[data-hv-collections]");
    const heading = this.container.querySelector("[data-hv-heading]");
    if (heading) {
      const current = this.currentCollection();
      heading.textContent = current
        ? current.title
        : this.filter === "none"
          ? t("home_videos_unsorted", "Unsorted")
          : t("home_videos_all", "All videos");
    }
    const chip = (key, label, count, selected) =>
      `<button class="hv-chip focusable${selected ? " is-selected" : ""}" data-action="setFilter" data-collection="${escapeHtml(key)}" data-focus-key="filter:${escapeHtml(key)}">${escapeHtml(label)}${count != null ? ` <small>${Number(count)}</small>` : ""}</button>`;
    const totalReady = this.overview?.videos?.total;
    node.innerHTML = [
      chip("all", t("home_videos_all", "All videos"), totalReady, this.filter === "all"),
      chip("none", t("home_videos_unsorted", "Unsorted"), null, this.filter === "none"),
      ...this.collections.map((collection) =>
        chip(collection.id, collection.title, collection.videoCount, this.filter === collection.id)
      ),
      `<button class="hv-chip focusable" data-action="newCollection" data-focus-key="newCollection">+ ${escapeHtml(t("home_videos_new_collection", "New album"))}</button>`,
      ...(this.currentCollection()
        ? [
            `<button class="hv-chip focusable" data-action="editCollection" data-focus-key="editCollection">${escapeHtml(t("home_videos_rename_collection", "Rename album"))}</button>`,
            `<button class="hv-chip focusable" data-action="deleteCollection" data-focus-key="deleteCollection">${escapeHtml(t("home_videos_delete_collection", "Delete album"))}</button>`
          ]
        : [])
    ].join("");
  },

  currentCollection() {
    return this.collections.find((collection) => collection.id === this.filter) || null;
  },

  renderGrid() {
    const grid = this.container.querySelector("[data-hv-grid]");
    const empty = this.container.querySelector("[data-hv-empty]");
    empty.hidden = this.videos.length > 0;
    grid.innerHTML = this.videos
      .map((video) => {
        const processing = video.status === "processing";
        const failed = video.status === "failed";
        const badge = processing
          ? `<span class="hv-badge">${escapeHtml(t("home_videos_status_processing", "Processing"))}${video.progress != null ? ` ${Math.round(video.progress)}%` : ""}</span>`
          : failed
            ? `<span class="hv-badge is-failed">${escapeHtml(t("home_videos_status_failed", "Conversion failed"))}</span>`
            : "";
        const meta = [
          formatDate(video.recordedAt || video.createdAt),
          formatDuration(video.durationMs)
        ]
          .filter(Boolean)
          .join(" · ");
        return `
          <button class="hv-card focusable${processing ? " is-processing" : ""}" data-action="openVideo" data-id="${escapeHtml(video.id)}" data-focus-key="video:${escapeHtml(video.id)}">
            <img class="hv-card-thumb" src="${escapeHtml(video.thumbUrl || "")}" alt="" loading="lazy" decoding="async" />
            ${badge}
            <div class="hv-card-body">
              <div class="hv-card-title">${escapeHtml(video.title)}</div>
              <div class="hv-card-meta">${escapeHtml(meta)}</div>
            </div>
          </button>`;
      })
      .join("");
  },

  renderPanel() {
    const host = this.container.querySelector("[data-hv-panel]");
    if (!this.panel) {
      host.innerHTML = "";
      return;
    }
    if (this.panel.type === "collectionForm") {
      const collection = this.panel.collection;
      host.innerHTML = `
        <div class="hv-panel-backdrop" data-hv-backdrop>
          <form class="hv-panel" data-hv-form="collection">
            <h2>${escapeHtml(collection ? t("home_videos_rename_collection", "Rename album") : t("home_videos_new_collection", "New album"))}</h2>
            <div class="hv-form">
              <label>${escapeHtml(t("home_videos_field_title", "Title"))}<input class="hv-input focusable" name="title" required maxlength="200" value="${escapeHtml(collection?.title || "")}" data-focus-key="form:title" /></label>
              <label>${escapeHtml(t("home_videos_field_description", "Description"))}<textarea class="hv-input hv-textarea focusable" name="description" maxlength="2000" data-focus-key="form:description">${escapeHtml(collection?.description || "")}</textarea></label>
            </div>
            ${this.panel.error ? `<div class="hv-error">${escapeHtml(this.panel.error)}</div>` : ""}
            <div class="hv-panel-actions">
              <button type="submit" class="hv-btn is-primary focusable" data-focus-key="form:save">${escapeHtml(t("home_videos_save", "Save"))}</button>
              <button type="button" class="hv-btn focusable" data-action="closePanel" data-focus-key="form:cancel">${escapeHtml(t("home_videos_cancel", "Cancel"))}</button>
            </div>
          </form>
        </div>`;
      return;
    }
    const video = this.panel.video;
    if (this.panel.type === "videoEdit") {
      host.innerHTML = `
        <div class="hv-panel-backdrop" data-hv-backdrop>
          <form class="hv-panel" data-hv-form="video">
            <h2>${escapeHtml(t("home_videos_edit", "Edit details"))}</h2>
            <div class="hv-form">
              <label>${escapeHtml(t("home_videos_field_title", "Title"))}<input class="hv-input focusable" name="title" required maxlength="200" value="${escapeHtml(video.title)}" data-focus-key="form:title" /></label>
              <label>${escapeHtml(t("home_videos_field_description", "Description"))}<textarea class="hv-input hv-textarea focusable" name="description" maxlength="2000" data-focus-key="form:description">${escapeHtml(video.description || "")}</textarea></label>
              <label>${escapeHtml(t("home_videos_field_date", "Recorded on"))}<input class="hv-input focusable" type="date" name="recordedAt" value="${escapeHtml(toDateInputValue(video.recordedAt))}" data-focus-key="form:date" /></label>
            </div>
            ${this.panel.error ? `<div class="hv-error">${escapeHtml(this.panel.error)}</div>` : ""}
            <div class="hv-panel-actions">
              <button type="submit" class="hv-btn is-primary focusable" data-focus-key="form:save">${escapeHtml(t("home_videos_save", "Save"))}</button>
              <button type="button" class="hv-btn focusable" data-action="openVideo" data-id="${escapeHtml(video.id)}" data-focus-key="form:cancel">${escapeHtml(t("home_videos_cancel", "Cancel"))}</button>
            </div>
          </form>
        </div>`;
      return;
    }
    const inCollections = video.collections || [];
    const addable = this.collections.filter(
      (collection) => !inCollections.some((entry) => entry.id === collection.id)
    );
    const meta = [
      formatDate(video.recordedAt || video.createdAt),
      formatDuration(video.durationMs),
      video.width && video.height ? `${video.width}×${video.height}` : "",
      video.original
        ? `${escapeHtml(video.original.name || "")} · ${formatBytes(video.original.size)}`
        : "",
      video.converted ? `Web copy ${formatBytes(video.converted.size)}` : ""
    ]
      .filter(Boolean)
      .join(" · ");
    host.innerHTML = `
      <div class="hv-panel-backdrop" data-hv-backdrop>
        <div class="hv-panel">
          <h2>${escapeHtml(video.title)}</h2>
          <div class="hv-panel-meta">${meta}</div>
          ${video.description ? `<p>${escapeHtml(video.description)}</p>` : ""}
          ${video.status === "processing" ? `<div class="hv-upload-meta">${escapeHtml(t("home_videos_status_processing", "Processing"))}${video.progress != null ? ` ${Math.round(video.progress)}%` : ""}</div><div class="hv-progress"><span style="width:${Math.round(video.progress || 0)}%"></span></div>` : ""}
          ${video.status === "failed" ? `<div class="hv-error">${escapeHtml(t("home_videos_status_failed", "Conversion failed"))}${video.error ? `: ${escapeHtml(video.error)}` : ""}</div>` : ""}
          ${this.panel.error ? `<div class="hv-error">${escapeHtml(this.panel.error)}</div>` : ""}
          <div class="hv-panel-actions">
            ${video.status === "ready" ? `<button class="hv-btn is-primary focusable" data-action="play" data-id="${escapeHtml(video.id)}" data-focus-key="panel:play">▶ ${escapeHtml(t("home_videos_play", "Play"))}</button>` : ""}
            <button class="hv-btn focusable" data-action="editVideo" data-id="${escapeHtml(video.id)}" data-focus-key="panel:edit">${escapeHtml(t("home_videos_edit", "Edit details"))}</button>
            <button class="hv-btn focusable" data-action="download" data-id="${escapeHtml(video.id)}" data-focus-key="panel:download">${escapeHtml(t("home_videos_download", "Download original"))}</button>
            ${video.status === "failed" ? `<button class="hv-btn focusable" data-action="reconvert" data-id="${escapeHtml(video.id)}" data-focus-key="panel:reconvert">${escapeHtml(t("home_videos_reconvert", "Convert again"))}</button>` : ""}
            <button class="hv-btn is-danger focusable" data-action="deleteVideo" data-id="${escapeHtml(video.id)}" data-focus-key="panel:delete">${escapeHtml(t("home_videos_delete", "Delete video"))}</button>
          </div>
          <div class="hv-panel-actions">
            ${inCollections
              .map(
                (collection) =>
                  `<button class="hv-chip focusable" data-action="removeFromCollection" data-id="${escapeHtml(video.id)}" data-collection="${escapeHtml(collection.id)}" data-focus-key="panel:remove:${escapeHtml(collection.id)}">${escapeHtml(collection.title)} ✕</button>`
              )
              .join("")}
            ${
              addable.length
                ? `<select class="hv-select focusable" data-hv-add-collection data-focus-key="panel:addSelect">
                    <option value="">${escapeHtml(t("home_videos_add_to_collection", "Add to album"))}…</option>
                    ${addable.map((collection) => `<option value="${escapeHtml(collection.id)}">${escapeHtml(collection.title)}</option>`).join("")}
                  </select>`
                : ""
            }
            ${inCollections.length ? `<button class="hv-chip focusable" data-action="setCover" data-id="${escapeHtml(video.id)}" data-focus-key="panel:cover">${escapeHtml(t("home_videos_set_cover", "Use as album cover"))}</button>` : ""}
          </div>
          <div class="hv-panel-actions">
            <button class="hv-btn focusable" data-action="closePanel" data-focus-key="panel:close">${escapeHtml(t("home_videos_close", "Close"))}</button>
          </div>
        </div>
      </div>`;
  },

  // ---- events --------------------------------------------------------------

  onClick(event) {
    const actionNode = event.target.closest("[data-action]");
    if (actionNode && this.container.contains(actionNode)) {
      event.preventDefault();
      this.activate(actionNode);
      return;
    }
    if (event.target.closest("[data-hv-backdrop]") && event.target.matches("[data-hv-backdrop]")) {
      this.closePanel();
    }
  },

  onPointerActivate(target) {
    const actionNode = target?.closest?.("[data-action]");
    if (!actionNode || !this.container.contains(actionNode)) return false;
    if (actionNode.closest(".home-sidebar")) return false;
    this.activate(actionNode);
    return true;
  },

  onPointerFocus(target) {
    const key = target?.closest?.("[data-focus-key]")?.dataset?.focusKey;
    if (key) this.focusKey = key;
  },

  onChange(event) {
    const target = event.target;
    if (target.matches("[data-hv-file-input]")) {
      const files = Array.from(target.files || []);
      target.value = "";
      if (files.length) this.uploads.add(files, { collectionId: this.uploadCollectionId || null });
      return;
    }
    if (target.matches("[data-hv-upload-collection]")) {
      this.uploadCollectionId = target.value;
      return;
    }
    if (target.matches("[data-hv-status]")) {
      this.statusFilter = target.value;
      void this.reload();
      return;
    }
    if (target.matches("[data-hv-add-collection]") && target.value && this.panel?.video) {
      const collectionId = target.value;
      this.run(async () => {
        await LibraryApi.addToCollection(collectionId, this.panel.video.id);
      });
    }
  },

  onInput(event) {
    if (!event.target.matches("[data-hv-search]")) return;
    clearTimeout(this.searchTimer);
    const value = event.target.value;
    this.searchTimer = setTimeout(() => {
      this.query = value.trim();
      void this.reload({ quiet: true });
    }, SEARCH_DEBOUNCE_MS);
  },

  onSubmit(event) {
    const form = event.target.closest("[data-hv-form]");
    if (!form) return;
    event.preventDefault();
    const data = new FormData(form);
    if (form.dataset.hvForm === "collection") {
      const title = String(data.get("title") || "").trim();
      const description = String(data.get("description") || "").trim();
      const existing = this.panel?.collection;
      this.run(async () => {
        if (existing) await LibraryApi.updateCollection(existing.id, { title, description });
        else {
          const created = await LibraryApi.createCollection({ title, description });
          this.filter = created?.id || this.filter;
        }
        this.panel = null;
      });
      return;
    }
    if (form.dataset.hvForm === "video" && this.panel?.video) {
      const video = this.panel.video;
      const patch = {
        title: String(data.get("title") || "").trim(),
        description: String(data.get("description") || "").trim(),
        recordedAt: fromDateInputValue(String(data.get("recordedAt") || ""))
      };
      this.run(async () => {
        const updated = await LibraryApi.updateVideo(video.id, patch);
        this.panel = { type: "video", video: updated || { ...video, ...patch } };
      });
    }
  },

  onDrag(event) {
    const zone = this.container.querySelector("[data-hv-dropzone]");
    if (!zone) return;
    if (event.type === "drop") {
      event.preventDefault();
      zone.classList.remove("is-dragover");
      const files = Array.from(event.dataTransfer?.files || []).filter(
        (file) =>
          /^video\//.test(file.type) ||
          /\.(mov|mkv|mp4|m4v|avi|mts|m2ts|webm|3gp|wmv)$/i.test(file.name)
      );
      if (files.length) this.uploads.add(files, { collectionId: this.uploadCollectionId || null });
      return;
    }
    if (event.type === "dragleave") {
      if (!zone.contains(event.relatedTarget)) zone.classList.remove("is-dragover");
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    zone.classList.add("is-dragover");
  },

  onKeyDown(event) {
    const code = Number(event?.keyCode || 0);
    const target = event?.target;
    if (isEditable(target)) {
      // Let text fields keep their keys; Enter in the search box applies now.
      if (code === 13 && target.matches?.("[data-hv-search]")) {
        event.preventDefault?.();
        clearTimeout(this.searchTimer);
        this.query = target.value.trim();
        void this.reload({ quiet: true });
      }
      if (code === 38 || code === 40) {
        const direction = code === 38 ? "up" : "down";
        if (String(target.tagName).toUpperCase() !== "TEXTAREA") {
          event.preventDefault?.();
          this.moveFocus(direction);
        }
      }
      return;
    }
    if (code >= 37 && code <= 40) {
      event.preventDefault?.();
      this.moveFocus({ 37: "left", 38: "up", 39: "right", 40: "down" }[code]);
      return;
    }
    if (code === 13) {
      event.preventDefault?.();
      const focused = this.container.querySelector(".focusable.focused");
      if (!focused) return;
      if (focused.closest(".home-sidebar")) {
        focused.click();
        return;
      }
      if (focused.matches("select, input, textarea")) {
        focused.focus();
        return;
      }
      if (focused.dataset.action) this.activate(focused);
      else focused.click();
    }
  },

  moveFocus(direction) {
    const scope = this.panel ? this.container.querySelector("[data-hv-panel]") : this.container;
    ScreenUtils.moveFocusDirectional(scope, direction);
    const focused = this.container.querySelector(".focusable.focused");
    this.focusKey = focused?.dataset?.focusKey || this.focusKey;
    focused?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  },

  consumeBackRequest() {
    if (this.panel) {
      if (this.panel.type === "videoEdit") {
        this.panel = { type: "video", video: this.panel.video };
        this.render();
      } else {
        this.closePanel();
      }
      return true;
    }
    return false;
  },

  closePanel() {
    this.panel = null;
    this.render();
  },

  async run(work) {
    try {
      await work();
      if (this.panel) this.panel.error = "";
    } catch (error) {
      if (this.panel) this.panel.error = error?.message || String(error);
      else this.error = error?.message || String(error);
    }
    await this.reload({ quiet: true });
    this.schedulePolling();
  },

  activate(node) {
    const action = String(node.dataset.action || "");
    const id = node.dataset.id;
    const video = id ? this.videos.find((entry) => entry.id === id) || this.panel?.video : null;
    switch (action) {
      case "chooseFiles":
        this.container.querySelector("[data-hv-file-input]")?.click();
        return;
      case "clearFinished":
        this.uploads.clearFinished();
        return;
      case "uploadCancel":
        this.uploads.cancel(node.dataset.upload);
        return;
      case "uploadRetry":
        this.uploads.retry(node.dataset.upload);
        return;
      case "uploadRemove":
        this.uploads.remove(node.dataset.upload);
        return;
      case "setFilter":
        this.filter = node.dataset.collection || "all";
        this.focusKey = `filter:${this.filter}`;
        void this.reload();
        return;
      case "newCollection":
        this.panel = { type: "collectionForm", collection: null };
        this.render();
        return;
      case "editCollection":
        this.panel = { type: "collectionForm", collection: this.currentCollection() };
        this.render();
        return;
      case "deleteCollection": {
        const collection = this.currentCollection();
        if (!collection) return;
        this.confirm(
          t("home_videos_delete_collection", "Delete album"),
          t("home_videos_delete_collection_confirm", "Delete this album? Its videos are kept."),
          () =>
            this.run(async () => {
              await LibraryApi.deleteCollection(collection.id);
              this.filter = "all";
            })
        );
        return;
      }
      case "openVideo":
        if (video) {
          this.panel = { type: "video", video };
          this.render();
        }
        return;
      case "closePanel":
        this.closePanel();
        return;
      case "editVideo":
        if (video) {
          this.panel = { type: "videoEdit", video };
          this.render();
        }
        return;
      case "play":
        if (video) this.play(video);
        return;
      case "download":
        if (video) this.download(video);
        return;
      case "reconvert":
        if (video) this.run(() => LibraryApi.reconvertVideo(video.id));
        return;
      case "removeFromCollection":
        if (video)
          this.run(() => LibraryApi.removeFromCollection(node.dataset.collection, video.id));
        return;
      case "setCover":
        if (video && video.collections?.length) {
          this.run(async () => {
            for (const collection of video.collections) {
              await LibraryApi.updateCollection(collection.id, { coverVideoId: video.id });
            }
          });
        }
        return;
      case "deleteVideo":
        if (video) {
          this.confirm(
            t("home_videos_delete", "Delete video"),
            t(
              "home_videos_delete_confirm",
              "Delete this video and its files? This cannot be undone."
            ),
            () =>
              this.run(async () => {
                await LibraryApi.deleteVideo(video.id);
                this.panel = null;
              })
          );
        }
        return;
      default:
        return;
    }
  },

  confirm(title, subtitle, onConfirm) {
    const dialog = new NuvioDialog({
      title,
      subtitle,
      onDismiss: () => dialog.destroy(),
      buttons: [
        {
          label: t("home_videos_cancel", "Cancel"),
          key: "cancel",
          onAction: () => dialog.destroy()
        },
        {
          label: title,
          key: "confirm",
          danger: true,
          onAction: () => {
            dialog.destroy();
            onConfirm();
          }
        }
      ]
    });
    dialog.mount(document.body);
  },

  play(video) {
    Router.navigate("detail", {
      itemId: video.metaId || `hv:${video.id}`,
      itemType: "movie",
      fallbackTitle: video.title,
      fallbackPoster: video.thumbUrl || "",
      fallbackBackground: video.thumbUrl || "",
      addonBaseUrl: this.builtInAddonBase(),
      addonId: ADDON_ID,
      addonName: "Home Videos",
      catalogType: "movie"
    });
  },

  download(video) {
    const link = document.createElement("a");
    link.href = video.downloadUrl || `/media/${encodeURIComponent(video.id)}/original?download=1`;
    link.download = video.original?.name || "";
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    link.remove();
  }
};
