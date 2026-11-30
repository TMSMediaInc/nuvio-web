import { Platform } from "../index.js";

// Viewport-aware sizing for the web target. The TV layout is designed for a
// 1920 px canvas; phones and tablets get proportionally smaller cards so rows
// still show two or three posters.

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

// A phone in either orientation: the short side is phone-sized, and in
// landscape the pointer is a finger (a small desktop window keeps the TV layout).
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
  return Platform.isWeb() && width > WEB_PHONE_MAX_WIDTH && width <= WEB_TABLET_MAX_WIDTH;
}

// Multiplier applied to Home card sizes that upstream computes in JS from the
// user's poster-width setting (dp × 2 for the TV canvas).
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
    return 0.72;
  }
  return 1;
}
