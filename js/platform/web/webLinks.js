import { Platform } from "../index.js";
import { I18n } from "../../i18n/index.js";

function escapeAttribute(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]
  );
}

// Device-code sign-ins (Nuvio account, Trakt, SIMKL, MDBList, Debrid) show a
// QR code for a phone. In a browser the "other device" is this one: render a
// link that opens the verification page in a new tab. Empty on TV targets.
export function renderWebOpenLink(url, { label = null, className = "" } = {}) {
  if (!Platform.isWeb()) {
    return "";
  }
  const href = String(url || "").trim();
  if (!/^https?:\/\//i.test(href)) {
    return "";
  }
  const text = label || I18n.t("auth_qr_open_link_web", {}, { fallback: "Open the sign-in page" });
  return `<a class="settings-web-open-link focusable ${escapeAttribute(className)}" data-zone="content" href="${escapeAttribute(href)}" target="_blank" rel="noopener">${escapeAttribute(text)}</a>`;
}

export function openExternal(url) {
  const href = String(url || "").trim();
  if (!/^https?:\/\//i.test(href)) {
    return false;
  }
  try {
    globalThis.open?.(href, "_blank", "noopener");
    return true;
  } catch (_) {
    return false;
  }
}
