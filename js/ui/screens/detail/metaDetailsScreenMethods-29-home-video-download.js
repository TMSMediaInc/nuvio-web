import { Platform } from "../../../platform/index.js";
import { I18n } from "../../../i18n/index.js";

// Web target: titles served by the built-in Home Videos add-on (`hv:` ids)
// get a Download button that fetches the original file from the server.
const HOME_VIDEO_ID_PREFIX = "hv:";

function escapeHtml(value = "") {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function createMetaDetailsScreenMethods29() {
  return {
    homeVideoIdOf() {
      const itemId = String(this.params?.itemId || this.meta?.id || "");
      if (!Platform.isWeb() || !itemId.startsWith(HOME_VIDEO_ID_PREFIX)) {
        return "";
      }
      const id = itemId.slice(HOME_VIDEO_ID_PREFIX.length).split(":")[0];
      return /^[A-Za-z0-9_-]{4,64}$/.test(id) ? id : "";
    },

    renderHomeVideoDownloadButton() {
      if (!this.homeVideoIdOf()) {
        return "";
      }
      const label = I18n.t("detail_download_original", {}, { fallback: "Download" });
      return `<button class="series-secondary-btn focusable" data-action="downloadOriginal" aria-label="${escapeHtml(label)}">${escapeHtml(label)}</button>`;
    },

    downloadHomeVideoOriginal() {
      const id = this.homeVideoIdOf();
      if (!id) {
        return;
      }
      const link = document.createElement("a");
      link.href = `/media/${encodeURIComponent(id)}/original?download=1`;
      link.rel = "noopener";
      document.body.appendChild(link);
      link.click();
      link.remove();
    }
  };
}
