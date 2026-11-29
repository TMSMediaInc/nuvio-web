import { isBackEvent, normalizeKeyEvent } from "../sharedKeys.js";
import { installTitanRemote, isTitanOsUserAgent } from "../titanRemote.js";
import { installWebWakeLock } from "../web/webWakeLock.js";
import { installWebFetchCredentials } from "../web/webFetchCredentials.js";

const BACK_KEY_CODES = [461, 10009, 27, 8];

function matchesMedia(query) {
  try {
    return Boolean(globalThis.matchMedia?.(query)?.matches);
  } catch (_) {
    return false;
  }
}

function detectTouch() {
  const navigatorRef = globalThis.navigator;
  return (
    Number(navigatorRef?.maxTouchPoints || 0) > 0 ||
    matchesMedia("(pointer: coarse)") ||
    "ontouchstart" in (globalThis.window || {})
  );
}

function detectHover() {
  return matchesMedia("(hover: hover)") && matchesMedia("(pointer: fine)");
}

function applyWebRootClasses() {
  const root = globalThis.document?.documentElement;
  const body = globalThis.document?.body;
  const classes = ["web-platform", detectTouch() ? "web-touch" : "web-no-touch"];
  if (detectHover()) {
    classes.push("web-hover");
  }
  for (const target of [root, body]) {
    target?.classList?.add(...classes);
  }
}

export const browserAdapter = {
  name: "browser",

  init() {
    if (isTitanOsUserAgent(globalThis.navigator?.userAgent)) {
      installTitanRemote();
    }
    applyWebRootClasses();
    installWebFetchCredentials();
  },

  exitApp() {
    // A browser tab cannot close itself and a PWA window should not vanish on
    // Back; Home's Back handling (sidebar toggle) is the end of the stack.
    return false;
  },

  isBackEvent(event) {
    return isBackEvent(event, BACK_KEY_CODES);
  },

  normalizeKey(event) {
    return normalizeKeyEvent(event, BACK_KEY_CODES);
  },

  getDeviceLabel() {
    return "Web Browser";
  },

  getCapabilities() {
    return {
      hlsJs: Boolean(globalThis.Hls?.isSupported?.()),
      dashJs: Boolean(globalThis.dashjs?.MediaPlayer),
      nativeVideo: true,
      webosAvplay: false,
      tizenAvplay: false,
      // Mouse / trackpad / touch input: the focus engine binds hover-to-focus
      // and click-to-activate when this is true (webOS does the same for the
      // Magic Remote).
      hasPointer: true,
      hasHover: detectHover(),
      hasTouch: detectTouch(),
      fullscreen: Boolean(
        globalThis.document?.fullscreenEnabled || globalThis.document?.webkitFullscreenEnabled
      )
    };
  },

  prepareVideoElement(videoElement) {
    if (!videoElement) {
      return;
    }
    videoElement.setAttribute("playsinline", "");
    videoElement.setAttribute("webkit-playsinline", "");
    installWebWakeLock(videoElement);
  }
};
