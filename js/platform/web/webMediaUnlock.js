import { Platform } from "../index.js";

// iPhone Safari only lets a <video> start with sound from a user gesture, and
// the gesture that picks a stream is long gone by the time the relay has
// probed the source and built the HLS session (seconds later). WebKit lifts
// that restriction for an element once play() was called on it during a
// gesture, so every tap, click or key press "unlocks" the shared player
// element while it has no source; the real play() then succeeds later.
//
// When sound is still refused, the controller starts muted and flags it; the
// next gesture unmutes (see PlayerController.tryWebMutedPlayFallback).

const GESTURE_EVENTS = ["click", "touchend", "keydown"];

let installed = false;

export function installWebMediaUnlock({ getVideo, onGesture } = {}) {
  if (installed || !Platform.isWeb() || !globalThis.document) {
    return;
  }
  installed = true;
  const handler = () => {
    const video = typeof getVideo === "function" ? getVideo() : null;
    try {
      onGesture?.();
    } catch (_) {
      // Best effort.
    }
    if (!video) return;
    // Only an idle element: a src attribute or loaded media (networkState
    // above NETWORK_EMPTY; currentSrc lingers after load()) means a real
    // playback that must not be resumed behind the user's back.
    if (video.getAttribute("src") || Number(video.networkState) !== 0) return;
    try {
      const promise = video.play();
      promise?.catch?.(() => null);
    } catch (_) {
      // Older WebKit throws instead of rejecting; nothing to do.
    }
  };
  for (const type of GESTURE_EVENTS) {
    globalThis.addEventListener(type, handler, { capture: true, passive: true });
  }
}
