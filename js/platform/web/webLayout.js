import { Platform } from "../index.js";

// Viewport-aware sizing for the web target. The browser build uses the
// NuvioMobile layout on every screen size; phones get the smallest tokens,
// tablets and desktops scale the same layout up (see web/web.css).

export const WEB_PHONE_MAX_WIDTH = 700;
export const WEB_TABLET_MAX_WIDTH = 1100;

export function getWebViewportWidth() {
  return Number(globalThis.innerWidth || globalThis.document?.documentElement?.clientWidth || 0);
}

export function getWebViewportHeight() {
  return Number(globalThis.innerHeight || globalThis.document?.documentElement?.clientHeight || 0);
}

function hasCoarsePointer() {
  try {
    return Boolean(globalThis.matchMedia?.("(pointer: coarse)")?.matches);
  } catch (_) {
    return false;
  }
}

// The mobile layout is the only web layout.
export function isWebMobileUi() {
  return Platform.isWeb();
}

// A phone in either orientation: the short side is phone-sized, and in
// landscape the pointer is a finger (a small desktop window is "wide").
// Drives the touch player chrome, fullscreen-on-play and orientation lock.
export function isWebPhoneViewport() {
  if (!Platform.isWeb()) {
    return false;
  }
  const width = getWebViewportWidth();
  const height = getWebViewportHeight();
  if (!width) {
    return false;
  }
  if (width <= WEB_PHONE_MAX_WIDTH) {
    return true;
  }
  return height > 0 && height <= 520 && hasCoarsePointer();
}

export function isWebTabletViewport() {
  const width = getWebViewportWidth();
  return Platform.isWeb() && !isWebPhoneViewport() && width <= WEB_TABLET_MAX_WIDTH;
}

export function isWebDesktopViewport() {
  return Platform.isWeb() && !isWebPhoneViewport() && getWebViewportWidth() > WEB_TABLET_MAX_WIDTH;
}

// Multiplier applied to Home card sizes that upstream computes in JS from the
// user's poster-width setting (dp × 2 for the TV canvas). 126 dp posters come
// out at ~107 px on a phone, ~150 px on a tablet and ~170 px on a desktop.
export function getWebHomeCardScale() {
  if (!Platform.isWeb()) {
    return 1;
  }
  const width = getWebViewportWidth();
  if (!width) {
    return 1;
  }
  if (isWebPhoneViewport()) {
    return width <= WEB_PHONE_MAX_WIDTH ? 0.47 : 0.55;
  }
  if (width <= WEB_TABLET_MAX_WIDTH) {
    return 0.66;
  }
  return 0.75;
}
