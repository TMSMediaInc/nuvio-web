import { Platform } from "../index.js";

// Viewport-aware sizing for the web target. The TV layout is designed for a
// 1920 px canvas; phones and tablets get proportionally smaller cards so rows
// still show two or three posters.

export const WEB_PHONE_MAX_WIDTH = 700;
export const WEB_TABLET_MAX_WIDTH = 1100;

export function getWebViewportWidth() {
  return Number(globalThis.innerWidth || globalThis.document?.documentElement?.clientWidth || 0);
}

export function isWebPhoneViewport() {
  return (
    Platform.isWeb() && getWebViewportWidth() > 0 && getWebViewportWidth() <= WEB_PHONE_MAX_WIDTH
  );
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
  if (width <= WEB_PHONE_MAX_WIDTH) {
    return 0.47;
  }
  if (width <= WEB_TABLET_MAX_WIDTH) {
    return 0.72;
  }
  return 1;
}
