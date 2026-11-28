// Keeps the screen awake while a <video> is playing in a normal browser via
// the Screen Wake Lock API. Mirrors the webOS keep-awake behaviour without
// the Luna/window-property parts.

export function installWebWakeLock(video) {
  const wakeLockApi = globalThis.navigator?.wakeLock;
  if (!video || !wakeLockApi || typeof wakeLockApi.request !== "function") {
    return () => {};
  }

  let lock = null;
  let pending = false;

  async function acquire() {
    if (lock || pending) return;
    pending = true;
    try {
      const nextLock = await wakeLockApi.request("screen");
      nextLock.addEventListener?.("release", () => {
        if (lock === nextLock) lock = null;
      });
      if (video.paused || video.ended || document.hidden) {
        await nextLock.release().catch(() => null);
      } else {
        lock = nextLock;
      }
    } catch (_) {
      lock = null;
    } finally {
      pending = false;
    }
  }

  function release() {
    const current = lock;
    lock = null;
    if (current && typeof current.release === "function") {
      current.release().catch(() => null);
    }
  }

  const onVisibility = () => {
    if (document.hidden) {
      release();
    } else if (!video.paused && !video.ended) {
      void acquire();
    }
  };

  video.addEventListener("playing", acquire);
  video.addEventListener("pause", release);
  video.addEventListener("ended", release);
  video.addEventListener("emptied", release);
  document.addEventListener("visibilitychange", onVisibility);

  return () => {
    release();
    video.removeEventListener("playing", acquire);
    video.removeEventListener("pause", release);
    video.removeEventListener("ended", release);
    video.removeEventListener("emptied", release);
    document.removeEventListener("visibilitychange", onVisibility);
  };
}
