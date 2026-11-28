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

export async function toggleFullscreen(element, video = null) {
  if (isFullscreenActive()) {
    await exitFullscreen();
    return false;
  }
  return enterFullscreen(element, video);
}
