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
