// Fullscreen helpers for the web target (desktop Fullscreen API, WebKit
// prefixes, and iOS Safari's video-only fullscreen fallback).

export function isFullscreenActive() {
  const documentRef = globalThis.document;
  return Boolean(documentRef?.fullscreenElement || documentRef?.webkitFullscreenElement);
}

export async function exitFullscreen() {
  const documentRef = globalThis.document;
  if (!documentRef) return false;
  try {
    if (typeof documentRef.exitFullscreen === "function") {
      await documentRef.exitFullscreen();
    } else if (typeof documentRef.webkitExitFullscreen === "function") {
      documentRef.webkitExitFullscreen();
    }
  } catch (_) {
    return false;
  }
  return true;
}

export async function enterFullscreen(element, video = null) {
  const target = element || globalThis.document?.documentElement;
  if (!target) return false;
  try {
    if (typeof target.requestFullscreen === "function") {
      await target.requestFullscreen({ navigationUI: "hide" });
      return true;
    }
    if (typeof target.webkitRequestFullscreen === "function") {
      target.webkitRequestFullscreen();
      return true;
    }
    if (video && typeof video.webkitEnterFullscreen === "function") {
      // iPhone Safari: only the <video> element can go fullscreen.
      video.webkitEnterFullscreen();
      return true;
    }
  } catch (_) {
    // Fullscreen needs a user gesture; ignore refusals.
  }
  return false;
}

// Phones: the mobile app plays full screen in landscape. Call this inside the
// tap that starts playback (the API needs the gesture); iPhone Safari has no
// element fullscreen, so there the player stays inline and its Full screen
// button opens the native video player instead.
export function requestPhoneFullscreen() {
  const target = globalThis.document?.documentElement;
  if (!target || typeof target.requestFullscreen !== "function") return false;
  void enterFullscreen(target).then((ok) => {
    if (!ok) return;
    try {
      const lock = globalThis.screen?.orientation?.lock?.("landscape");
      if (lock && typeof lock.catch === "function") lock.catch(() => null);
    } catch (_) {
      // Optional.
    }
  });
  return true;
}

export async function toggleFullscreen(element, video = null) {
  if (isFullscreenActive()) {
    await exitFullscreen();
    return false;
  }
  return enterFullscreen(element, video);
}
