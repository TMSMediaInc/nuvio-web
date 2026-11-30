import { Platform } from "../../../platform/index.js";
import { isFullscreenActive, toggleFullscreen } from "../../../platform/web/webFullscreen.js";
/* eslint-disable no-unused-vars */
import * as internals from "./playerScreenContext.js";

// Web-target player extras: mouse-move reveals the controls, double-click on
// the video toggles fullscreen, F / M keyboard shortcuts (see methods 71).
const POINTER_REVEAL_THROTTLE_MS = 200;

export function createPlayerScreenMethods78() {
  const { PlayerController, t } = internals;

  return {
    installWebPlayerExtras() {
      if (!Platform.isWeb() || !this.container || this.webPlayerExtrasInstalled) {
        return;
      }
      this.webPlayerExtrasInstalled = true;
      let lastReveal = 0;

      this.container.addEventListener("mousemove", (event) => {
        if (event?.pointerType === "touch") {
          return;
        }
        const now = Date.now();
        if (now - lastReveal < POINTER_REVEAL_THROTTLE_MS) {
          return;
        }
        lastReveal = now;
        this.revealControlsFromPointer();
      });

      this.container.addEventListener("dblclick", (event) => {
        const video = this.container?.querySelector?.("#videoPlayer");
        if (!video || !(event.target === video || event.target?.closest?.("#videoPlayer") === video)) {
          return;
        }
        event.preventDefault();
        void this.toggleWebFullscreen();
      });

      const syncFullscreenClass = () => {
        this.container?.classList?.toggle("player-web-fullscreen", isFullscreenActive());
      };
      document.addEventListener("fullscreenchange", syncFullscreenClass);
      document.addEventListener("webkitfullscreenchange", syncFullscreenClass);
    },

    // Web-only buttons inside the rendered player UI: Back (top-left, the TV
    // Back key) and Fullscreen (bottom-right, next to the time label).
    installWebPlayerChrome(root) {
      if (!Platform.isWeb() || !root) {
        return;
      }
      const overlay = root.querySelector("#playerControlsOverlay");
      const row = root.querySelector(".player-controls-row");
      if (!overlay || !row || overlay.querySelector(".player-web-back")) {
        return;
      }
      const stop = (event) => {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
      };
      const back = document.createElement("button");
      back.type = "button";
      back.className = "player-web-back";
      back.title = t("player_go_back", {}, "Back");
      back.setAttribute("aria-label", back.title);
      back.innerHTML =
        '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path fill="currentColor" d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/></svg>';
      back.addEventListener("pointerdown", stop);
      back.addEventListener("click", (event) => {
        stop(event);
        // The same path as the Back key: closes dialogs first, then leaves.
        void this.onKeyDown({ keyCode: 27, key: "Escape", preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} });
      });
      overlay.appendChild(back);

      const fullscreen = document.createElement("button");
      fullscreen.type = "button";
      fullscreen.className = "player-web-fullscreen";
      const syncFullscreenButton = () => {
        const active = isFullscreenActive();
        fullscreen.title = active ? t("player_web_exit_fullscreen", {}, "Exit full screen") : t("player_web_fullscreen", {}, "Full screen");
        fullscreen.setAttribute("aria-label", fullscreen.title);
        fullscreen.innerHTML = active
          ? '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path fill="currentColor" d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z"/></svg>'
          : '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path fill="currentColor" d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/></svg>';
      };
      syncFullscreenButton();
      fullscreen.addEventListener("pointerdown", stop);
      fullscreen.addEventListener("click", (event) => {
        stop(event);
        void this.toggleWebFullscreen().then(() => setTimeout(syncFullscreenButton, 50));
      });
      document.addEventListener("fullscreenchange", syncFullscreenButton);
      document.addEventListener("webkitfullscreenchange", syncFullscreenButton);
      row.appendChild(fullscreen);
    },

    revealControlsFromPointer() {
      if (
        this.isExternalFrameMode?.() ||
        this.isDialogOpen?.() ||
        this.isStartupErrorVisible?.() ||
        this.isPostPlayVisible?.() ||
        this.isSeekOverlaySuppressingControls?.()
      ) {
        return;
      }
      if (!this.controlsVisible) {
        this.setControlsVisible(true);
      }
      this.resetControlsAutoHide();
    },

    async toggleWebFullscreen() {
      const video = this.container?.querySelector?.("#videoPlayer") || PlayerController.video || null;
      await toggleFullscreen(this.container, video);
    },

    toggleWebMute() {
      const video = PlayerController.video;
      if (!video) {
        return;
      }
      video.muted = !video.muted;
      this.showAspectToast?.(video.muted ? t("player_web_muted", {}, "Muted") : t("player_web_unmuted", {}, "Sound on"));
    }
  };
}
