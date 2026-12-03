import { Platform } from "../../../platform/index.js";
import { enterFullscreen, exitFullscreen, isFullscreenActive, toggleFullscreen } from "../../../platform/web/webFullscreen.js";
import { isWebPhoneViewport } from "../../../platform/web/webLayout.js";
/* eslint-disable no-unused-vars */
import * as internals from "./playerScreenContext.js";

// Web-target player extras.
//
// Desktop: mouse-move reveals the TV controls, double-click toggles
// fullscreen, F / M shortcuts (see methods 71), plus a Back button top-left and
// a Full screen button next to the time label.
//
// Phones: the TV control bar is replaced by a touch chrome laid out like the
// NuvioMobile player — Back top-left, Lock and Full screen top-right, replay /
// play / forward in the centre, title, a draggable seek bar and a scrolling
// action row at the bottom. Gestures: tap toggles the chrome, double-tap on
// the left / right third seeks 10 s (repeated taps add up), a horizontal drag
// scrubs, a vertical drag on the right adjusts volume and on the left
// brightness, holding the surface plays at 2×.
const POINTER_REVEAL_THROTTLE_MS = 200;
const CHROME_AUTO_HIDE_MS = 3500;
const DOUBLE_TAP_MS = 280;
const SEEK_TAP_RESET_MS = 800;
const SEEK_STEP_SECONDS = 10;
const LONG_PRESS_MS = 450;
const DRAG_THRESHOLD_PX = 12;
const HOLD_SPEED = 2;

const ICONS = {
  back: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/></svg>',
  lock: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M18 8h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zM9 6c0-1.66 1.34-3 3-3s3 1.34 3 3v2H9V6zm9 14H6V10h12v10zm-6-3c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2z"/></svg>',
  unlock:
    '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 17c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm6-9h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6h1.9c0-1.71 1.39-3.1 3.1-3.1 1.71 0 3.1 1.39 3.1 3.1v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm0 12H6V10h12v10z"/></svg>',
  fullscreen:
    '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/></svg>',
  exitFullscreen:
    '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z"/></svg>',
  play: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M8 5v14l11-7z"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>',
  replay:
    '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M11.99 5V1l-5 5 5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6h-2c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8zm-1.1 11h-.85v-3.26l-1.01.31v-.69l1.77-.63h.09V16zm4.28-1.76c0 .32-.03.6-.1.82s-.17.42-.29.57-.28.26-.45.33-.37.1-.59.1-.41-.03-.59-.1-.33-.18-.46-.33-.23-.34-.3-.57-.11-.5-.11-.82v-.74c0-.32.03-.6.1-.82s.17-.42.29-.57.28-.26.45-.33.37-.1.59-.1.41.03.59.1.33.18.46.33.23.34.3.57.11.5.11.82v.74zm-.85-.86c0-.19-.01-.35-.04-.48s-.07-.23-.12-.31-.11-.14-.19-.17-.16-.05-.25-.05-.18.02-.25.05-.14.09-.19.17-.09.18-.12.31-.04.29-.04.48v.97c0 .19.01.35.04.48s.07.24.12.32.11.14.19.17.16.05.25.05.18-.02.25-.05.14-.09.19-.17.09-.19.11-.32.04-.29.04-.48v-.97z"/></svg>',
  forward:
    '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M18 13c0 3.31-2.69 6-6 6s-6-2.69-6-6 2.69-6 6-6v4l5-5-5-5v4c-4.42 0-8 3.58-8 8s3.58 8 8 8 8-3.58 8-8h-2zm-7.46 .04h-.85v-3.26l-1.01.31v-.69l1.77-.63h.09v4.27zm4.28-1.76c0 .32-.03.6-.1.82s-.17.42-.29.57-.28.26-.45.33-.37.1-.59.1-.41-.03-.59-.1-.33-.18-.46-.33-.23-.34-.3-.57-.11-.5-.11-.82v-.74c0-.32.03-.6.1-.82s.17-.42.29-.57.28-.26.45-.33.37-.1.59-.1.41.03.59.1.33.18.46.33.23.34.3.57.11.5.11.82v.74zm-.85-.86c0-.19-.01-.35-.04-.48s-.07-.23-.12-.31-.11-.14-.19-.17-.16-.05-.25-.05-.18.02-.25.05-.14.09-.19.17-.09.18-.12.31-.04.29-.04.48v.97c0 .19.01.35.04.48s.07.24.12.32.11.14.19.17.16.05.25.05.18-.02.25-.05.14-.09.19-.17.09-.19.11-.32.04-.29.04-.48v-.97z"/></svg>',
  subtitles:
    '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 14H4V6h16v12zM6 10h2v2H6zm0 4h8v2H6zm10 0h2v2h-2zm-6-4h8v2h-8z"/></svg>',
  audio:
    '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>',
  chapters:
    '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M3 9h14V7H3v2zm0 4h14v-2H3v2zm0 4h14v-2H3v2zm16 0h2v-2h-2v2zm0-10v2h2V7h-2zm0 6h2v-2h-2v2z"/></svg>',
  source:
    '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M19.35 10.04A7.49 7.49 0 0 0 12 4C9.11 4 6.6 5.64 5.35 8.04A5.994 5.994 0 0 0 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96z"/></svg>',
  episodes:
    '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M4 6H2v14c0 1.1.9 2 2 2h14v-2H4V6zm16-4H8c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-8 12.5v-9l6 4.5-6 4.5z"/></svg>',
  speed:
    '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M20.38 8.57l-1.23 1.85a8 8 0 0 1-.22 7.58H5.07A8 8 0 0 1 15.58 6.85l1.85-1.23A10 10 0 0 0 3.35 19a2 2 0 0 0 1.72 1h13.85a2 2 0 0 0 1.74-1 10 10 0 0 0-.27-10.44zm-9.79 6.84a2 2 0 0 0 2.83 0l5.66-8.49-8.49 5.66a2 2 0 0 0 0 2.83z"/></svg>',
  aspect:
    '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M19 12h-2v3h-3v2h5v-5zM7 9h3V7H5v5h2V9zm14-6H3c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 16.01H3V4.99h18v14.02z"/></svg>',
  info: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M11 7h2v2h-2zm0 4h2v6h-2zm1-9C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18c-4.41 0-8-3.59-8-8s3.59-8 8-8 8 3.59 8 8-3.59 8-8 8z"/></svg>',
  party:
    '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z"/></svg>',
  next: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>'
};

const ACTION_ICONS = {
  playNextEpisode: "next",
  subtitleDialog: "subtitles",
  audioTrack: "audio",
  chapters: "chapters",
  source: "source",
  episodes: "episodes",
  speed: "speed",
  aspect: "aspect",
  streamInfo: "info",
  party: "party"
};
const ACTION_ORDER = [
  "playNextEpisode",
  "subtitleDialog",
  "audioTrack",
  "chapters",
  "source",
  "episodes",
  "speed",
  "aspect",
  "party",
  "streamInfo"
];

function formatClock(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

function iconButton(action, icon, title, extraClass = "") {
  return `<button type="button" class="pm-btn ${extraClass}" data-player-web-action="${action}" title="${title}" aria-label="${title}">${ICONS[icon] || ""}</button>`;
}

export function createPlayerScreenMethods78() {
  const { PlayerController, Router, t } = internals;

  return {
    installWebPlayerExtras() {
      if (!Platform.isWeb() || !this.container || this.webPlayerExtrasInstalled) {
        return;
      }
      this.webPlayerExtrasInstalled = true;
      let lastReveal = 0;

      this.container.addEventListener("mousemove", (event) => {
        if (event?.pointerType === "touch" || isWebPhoneViewport()) {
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
        if (isWebPhoneViewport()) {
          return;
        }
        const video = this.container?.querySelector?.("#videoPlayer");
        if (!video || !(event.target === video || event.target?.closest?.("#videoPlayer") === video)) {
          return;
        }
        event.preventDefault();
        void this.toggleWebFullscreen();
      });

      // Sound was refused (iPhone Safari): the controller started muted.
      document.getElementById("videoPlayer")?.addEventListener("nuvio-web-muted-autoplay", () => {
        if (this.mobileChrome) {
          this.showMobileFeedback(t("player_web_tap_to_unmute", {}, "Muted · tap to unmute"), {
            durationMs: 6000
          });
        }
      });

      const syncFullscreenClass = () => {
        this.container?.classList?.toggle("player-web-fullscreen", isFullscreenActive());
        this.syncWebPlayerChrome?.();
      };
      document.addEventListener("fullscreenchange", syncFullscreenClass);
      document.addEventListener("webkitfullscreenchange", syncFullscreenClass);
    },

    // Called from renderPlayerUi after the TV markup is in place.
    installWebPlayerChrome(root) {
      if (!Platform.isWeb() || !root) {
        return;
      }
      this.container?.classList?.toggle("player-web-phone", isWebPhoneViewport());
      if (isWebPhoneViewport()) {
        this.installMobilePlayerChrome(root);
        return;
      }
      const overlay = root.querySelector("#playerControlsOverlay");
      const row = root.querySelector(".player-controls-row");
      if (!overlay || !row || overlay.querySelector(".player-web-back")) {
        return;
      }
      overlay.insertAdjacentHTML(
        "beforeend",
        `<button type="button" class="player-web-back" data-player-web-action="back" title="${t("player_go_back", {}, "Back")}" aria-label="${t("player_go_back", {}, "Back")}">${ICONS.back}</button>`
      );
      row.insertAdjacentHTML(
        "beforeend",
        `<button type="button" class="player-web-fullscreen" data-player-web-action="fullscreen" aria-label="${t("player_web_fullscreen", {}, "Full screen")}">${ICONS.fullscreen}</button>`
      );
      this.syncWebPlayerChrome();
    },

    /** Tap / click on any `[data-player-web-action]` (routed here by onPointerActivate). */
    handleWebPlayerAction(action, target = null) {
      switch (action) {
        case "back":
          this.leaveWebPlayer();
          return true;
        case "fullscreen":
          void this.toggleWebFullscreen();
          return true;
        case "playPause":
          this.togglePause();
          this.syncWebPlayerChrome();
          this.scheduleMobileChromeHide();
          return true;
        case "seekBack":
          this.seekWebRelative(-SEEK_STEP_SECONDS);
          return true;
        case "seekForward":
          this.seekWebRelative(SEEK_STEP_SECONDS);
          return true;
        case "lock":
          this.setMobilePlayerLocked(!this.mobilePlayerLocked);
          return true;
        case "unlock":
          this.setMobilePlayerLocked(false);
          return true;
        case "seek":
          return true; // handled by the drag listeners
        default:
          if (action) {
            this.performControlAction(action);
            this.scheduleMobileChromeHide();
            return true;
          }
          return false;
      }
    },

    leaveWebPlayer() {
      if (isFullscreenActive()) {
        void exitFullscreen();
      }
      try {
        globalThis.screen?.orientation?.unlock?.();
      } catch (_) {
        // Not locked.
      }
      const result = this.navigateBackToStreamScreen?.();
      if (!result) {
        void Router.back();
      }
    },

    seekWebRelative(deltaSeconds) {
      if (!this.isSeekBarAvailable?.()) {
        return;
      }
      const current = this.getPlaybackCurrentSeconds();
      const duration = this.getPlaybackDurationSeconds();
      if (!Number.isFinite(current)) {
        return;
      }
      let next = current + deltaSeconds;
      if (duration > 0) next = Math.min(duration, next);
      next = Math.max(0, next);
      this.seekPlaybackSeconds(next);
      this.syncWebPlayerChrome();
      this.scheduleMobileChromeHide();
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
      const target = isWebPhoneViewport() ? document.documentElement : this.container;
      await toggleFullscreen(target, video);
      if (isWebPhoneViewport() && isFullscreenActive()) {
        try {
          await globalThis.screen?.orientation?.lock?.("landscape");
        } catch (_) {
          // Orientation lock is optional (not available on iOS Safari).
        }
      }
      setTimeout(() => this.syncWebPlayerChrome(), 50);
    },

    toggleWebMute() {
      const video = PlayerController.video;
      if (!video) {
        return;
      }
      video.muted = !video.muted;
      this.showAspectToast?.(video.muted ? t("player_web_muted", {}, "Muted") : t("player_web_unmuted", {}, "Sound on"));
    },

    // -----------------------------------------------------------------------
    // Phone chrome

    installMobilePlayerChrome(root) {
      if (root.querySelector(".player-mobile-chrome")) {
        return;
      }
      const chrome = document.createElement("div");
      chrome.className = "player-mobile-chrome";
      chrome.innerHTML = `
        <div class="pm-gesture" data-player-web-action="surface"></div>
        <div class="pm-scrim pm-scrim-top"></div>
        <div class="pm-scrim pm-scrim-bottom"></div>
        <div class="pm-top">
          ${iconButton("back", "back", t("player_go_back", {}, "Back"), "pm-back")}
          <div class="pm-top-right">
            ${iconButton("lock", "lock", t("player_web_lock", {}, "Lock controls"), "pm-lock")}
            ${iconButton("fullscreen", "fullscreen", t("player_web_fullscreen", {}, "Full screen"), "pm-fullscreen")}
          </div>
        </div>
        <div class="pm-center">
          ${iconButton("seekBack", "replay", t("player_web_replay", {}, "Back 10 seconds"), "pm-seek-btn")}
          ${iconButton("playPause", "pause", t("player_pause", {}, "Pause"), "pm-play")}
          ${iconButton("seekForward", "forward", t("player_web_forward", {}, "Forward 10 seconds"), "pm-seek-btn")}
        </div>
        <div class="pm-bottom">
          <div class="pm-meta"><div class="pm-title"></div><div class="pm-subtitle"></div></div>
          <div class="pm-seek" data-player-web-action="seek" role="slider" aria-label="${t("cd_seek_bar", {}, "Seek bar")}">
            <div class="pm-seek-track"><div class="pm-seek-buffered"></div><div class="pm-seek-fill"></div><div class="pm-seek-thumb"></div></div>
          </div>
          <div class="pm-actions"><div class="pm-action-row"></div><div class="pm-time">0:00 / 0:00</div></div>
        </div>
        <div class="pm-feedback" aria-live="polite"></div>
        <div class="pm-locked"><button type="button" class="pm-btn pm-unlock" data-player-web-action="unlock" aria-label="${t("player_web_unlock", {}, "Unlock")}">${ICONS.unlock}</button><span>${t("player_web_tap_to_unlock", {}, "Tap to unlock")}</span></div>
      `;
      root.appendChild(chrome);
      this.mobileChrome = chrome;
      this.mobilePlayerLocked = false;
      this.bindMobileGestures(chrome.querySelector(".pm-gesture"));
      this.bindMobileSeekBar(chrome.querySelector(".pm-seek"));
      this.mobileChromeVisible = true;
      this.syncWebPlayerChrome();
      this.scheduleMobileChromeHide();
      if (this.mobileChromeTicker) clearInterval(this.mobileChromeTicker);
      this.mobileChromeTicker = setInterval(() => {
        if (!this.mobileChrome?.isConnected) {
          clearInterval(this.mobileChromeTicker);
          this.mobileChromeTicker = null;
          return;
        }
        this.syncWebPlayerChrome();
      }, 250);
    },

    setMobileChromeVisible(visible) {
      this.mobileChromeVisible = Boolean(visible);
      this.mobileChrome?.classList.toggle("is-visible", this.mobileChromeVisible);
      if (this.controlsVisible !== this.mobileChromeVisible && typeof this.setControlsVisible === "function") {
        this.setControlsVisible(this.mobileChromeVisible, { focus: false });
      }
      if (this.mobileChromeVisible) this.scheduleMobileChromeHide();
    },

    scheduleMobileChromeHide() {
      if (!this.mobileChrome) return;
      if (this.mobileChromeHideTimer) clearTimeout(this.mobileChromeHideTimer);
      this.mobileChromeHideTimer = setTimeout(() => {
        const video = PlayerController.video;
        if (this.isDialogOpen?.() || this.mobileSeekDrag || (video && video.paused)) {
          this.scheduleMobileChromeHide();
          return;
        }
        this.setMobileChromeVisible(false);
      }, CHROME_AUTO_HIDE_MS);
    },

    setMobilePlayerLocked(locked) {
      this.mobilePlayerLocked = Boolean(locked);
      this.mobileChrome?.classList.toggle("is-locked", this.mobilePlayerLocked);
      if (this.mobilePlayerLocked) {
        this.setMobileChromeVisible(false);
        this.showMobileFeedback(t("player_web_locked", {}, "Controls locked"));
      } else {
        this.setMobileChromeVisible(true);
      }
    },

    showMobileFeedback(text, { zone = "center", durationMs = 700 } = {}) {
      const node = this.mobileChrome?.querySelector(".pm-feedback");
      if (!node) return;
      node.textContent = text;
      node.dataset.zone = zone;
      node.classList.add("is-visible");
      if (this.mobileFeedbackTimer) clearTimeout(this.mobileFeedbackTimer);
      this.mobileFeedbackTimer = setTimeout(() => node.classList.remove("is-visible"), durationMs);
    },

    /** Mirrors player state into the phone chrome (and the desktop buttons). */
    syncWebPlayerChrome() {
      const fullscreenActive = isFullscreenActive();
      const desktopFs = this.container?.querySelector?.(".player-web-fullscreen");
      if (desktopFs) desktopFs.innerHTML = fullscreenActive ? ICONS.exitFullscreen : ICONS.fullscreen;
      const chrome = this.mobileChrome;
      if (!chrome || !chrome.isConnected) return;
      const video = PlayerController.video;
      const paused = Boolean(this.paused || video?.paused);
      const play = chrome.querySelector(".pm-play");
      if (play) {
        play.innerHTML = paused ? ICONS.play : ICONS.pause;
        play.setAttribute("aria-label", paused ? t("player_play", {}, "Play") : t("player_pause", {}, "Pause"));
      }
      const fs = chrome.querySelector(".pm-fullscreen");
      if (fs) fs.innerHTML = fullscreenActive ? ICONS.exitFullscreen : ICONS.fullscreen;
      const lock = chrome.querySelector(".pm-lock");
      if (lock) lock.innerHTML = this.mobilePlayerLocked ? ICONS.unlock : ICONS.lock;

      const title = this.container?.querySelector?.(".player-meta .player-title")?.textContent || "";
      const subtitle = this.container?.querySelector?.(".player-meta .player-subtitle")?.textContent || "";
      const titleNode = chrome.querySelector(".pm-title");
      const subtitleNode = chrome.querySelector(".pm-subtitle");
      if (titleNode && titleNode.textContent !== title) titleNode.textContent = title;
      if (subtitleNode && subtitleNode.textContent !== subtitle) subtitleNode.textContent = subtitle;

      const duration = this.getPlaybackDurationSeconds?.() || 0;
      const current = this.mobileSeekDrag ? this.mobileSeekDrag.seconds : this.getPlaybackCurrentSeconds?.() || 0;
      const live = this.isLivePlayback?.();
      const seek = chrome.querySelector(".pm-seek");
      if (seek) seek.classList.toggle("is-hidden", Boolean(live) || !(duration > 0));
      const ratio = duration > 0 ? Math.min(1, Math.max(0, current / duration)) : 0;
      const fill = chrome.querySelector(".pm-seek-fill");
      const thumb = chrome.querySelector(".pm-seek-thumb");
      if (fill) fill.style.width = `${ratio * 100}%`;
      if (thumb) thumb.style.left = `${ratio * 100}%`;
      const buffered = chrome.querySelector(".pm-seek-buffered");
      if (buffered && video?.buffered?.length && duration > 0) {
        let end = 0;
        for (let index = 0; index < video.buffered.length; index += 1) {
          if (video.buffered.start(index) <= current + 0.5) end = Math.max(end, video.buffered.end(index));
        }
        buffered.style.width = `${Math.min(100, (end / duration) * 100)}%`;
      }
      const time = chrome.querySelector(".pm-time");
      if (time) {
        const tvLabel = this.container?.querySelector?.("#playerTimeLabel")?.textContent || "";
        const text = live ? tvLabel : `${formatClock(current)} / ${formatClock(duration)}`;
        if (time.textContent !== text) time.textContent = text;
      }

      // Action row: the same actions the TV bar offers, minus play/pause and "more".
      const row = chrome.querySelector(".pm-action-row");
      if (row) {
        const available = new Set((this.getControlDefinitions?.() || []).map((entry) => entry.action));
        if (available.has("more")) {
          available.add("speed");
          available.add("aspect");
          available.add("streamInfo");
        }
        const signature = ACTION_ORDER.filter((action) => available.has(action)).join(",");
        if (row.dataset.signature !== signature) {
          row.dataset.signature = signature;
          row.innerHTML = ACTION_ORDER.filter((action) => available.has(action))
            .map((action) => {
              const definition = (this.getControlDefinitions?.() || []).find((entry) => entry.action === action);
              const label = definition?.title || action;
              return iconButton(action, ACTION_ICONS[action] || "info", label, "pm-action");
            })
            .join("");
        }
      }
    },

    bindMobileSeekBar(seek) {
      if (!seek) return;
      const seconds = (clientX) => {
        const rect = seek.getBoundingClientRect();
        const duration = this.getPlaybackDurationSeconds?.() || 0;
        const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
        return ratio * duration;
      };
      seek.addEventListener("pointerdown", (event) => {
        if (this.mobilePlayerLocked || !(this.getPlaybackDurationSeconds?.() > 0)) return;
        event.preventDefault();
        event.stopPropagation();
        seek.setPointerCapture?.(event.pointerId);
        this.mobileSeekDrag = { seconds: seconds(event.clientX) };
        seek.classList.add("is-dragging");
        this.showMobileFeedback(formatClock(this.mobileSeekDrag.seconds), { zone: "seek", durationMs: 60_000 });
        this.syncWebPlayerChrome();
      });
      seek.addEventListener("pointermove", (event) => {
        if (!this.mobileSeekDrag) return;
        event.preventDefault();
        this.mobileSeekDrag.seconds = seconds(event.clientX);
        this.showMobileFeedback(formatClock(this.mobileSeekDrag.seconds), { zone: "seek", durationMs: 60_000 });
        this.syncWebPlayerChrome();
      });
      const finish = (event) => {
        if (!this.mobileSeekDrag) return;
        event.preventDefault();
        const target = this.mobileSeekDrag.seconds;
        this.mobileSeekDrag = null;
        seek.classList.remove("is-dragging");
        this.mobileChrome?.querySelector(".pm-feedback")?.classList.remove("is-visible");
        this.seekPlaybackSeconds(target);
        this.syncWebPlayerChrome();
        this.scheduleMobileChromeHide();
      };
      seek.addEventListener("pointerup", finish);
      seek.addEventListener("pointercancel", finish);
      seek.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
    },

    bindMobileGestures(surface) {
      if (!surface) return;
      let lastTapAt = 0;
      let tapTimer = null;
      let seekTapTotal = 0;
      let seekTapResetTimer = null;
      let press = null;

      const zoneOf = (clientX) => {
        const width = surface.getBoundingClientRect().width || 1;
        const ratio = clientX / width;
        return ratio < 0.4 ? "left" : ratio > 0.6 ? "right" : "center";
      };

      const doubleTap = (clientX) => {
        const zone = zoneOf(clientX);
        if (zone === "center") {
          this.setMobileChromeVisible(!this.mobileChromeVisible);
          return;
        }
        const direction = zone === "left" ? -1 : 1;
        if (seekTapResetTimer) clearTimeout(seekTapResetTimer);
        seekTapTotal = (Math.sign(seekTapTotal) === direction ? seekTapTotal : 0) + direction * SEEK_STEP_SECONDS;
        seekTapResetTimer = setTimeout(() => {
          seekTapTotal = 0;
        }, SEEK_TAP_RESET_MS);
        this.seekWebRelative(direction * SEEK_STEP_SECONDS);
        this.showMobileFeedback(`${seekTapTotal > 0 ? "+" : "−"}${Math.abs(seekTapTotal)}s`, { zone, durationMs: SEEK_TAP_RESET_MS });
      };

      surface.addEventListener("pointerdown", (event) => {
        if (event.button !== 0 && event.pointerType === "mouse") return;
        const video = PlayerController.video;
        press = {
          id: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          startedAt: Date.now(),
          mode: null,
          startSeconds: this.getPlaybackCurrentSeconds?.() || 0,
          startVolume: video?.volume ?? 1,
          startBrightness: this.webVideoBrightness ?? 1,
          longPressTimer: setTimeout(() => {
            if (!press || press.mode) return;
            if (this.mobilePlayerLocked) return;
            press.mode = "hold";
            press.previousRate = PlayerController.getPlaybackRate?.() || 1;
            void PlayerController.setPlaybackRate?.(HOLD_SPEED);
            this.showMobileFeedback(`${HOLD_SPEED}×`, { zone: "center", durationMs: 60_000 });
          }, LONG_PRESS_MS)
        };
        surface.setPointerCapture?.(event.pointerId);
      });

      surface.addEventListener("pointermove", (event) => {
        if (!press || press.id !== event.pointerId) return;
        const dx = event.clientX - press.x;
        const dy = event.clientY - press.y;
        if (!press.mode) {
          if (Math.abs(dx) < DRAG_THRESHOLD_PX && Math.abs(dy) < DRAG_THRESHOLD_PX) return;
          clearTimeout(press.longPressTimer);
          if (this.mobilePlayerLocked) {
            press.mode = "ignored";
            return;
          }
          press.mode = Math.abs(dx) >= Math.abs(dy) ? "seek" : zoneOf(press.x) === "left" ? "brightness" : "volume";
          if (press.mode === "seek" && !(this.getPlaybackDurationSeconds?.() > 0 && this.isSeekBarAvailable?.())) {
            press.mode = "ignored";
          }
        }
        event.preventDefault();
        const rect = surface.getBoundingClientRect();
        if (press.mode === "seek") {
          const duration = this.getPlaybackDurationSeconds?.() || 0;
          const span = Math.min(duration, 240);
          const target = Math.min(duration, Math.max(0, press.startSeconds + (dx / Math.max(1, rect.width)) * span));
          press.seekTarget = target;
          const delta = target - press.startSeconds;
          this.showMobileFeedback(`${formatClock(target)}  (${delta >= 0 ? "+" : "−"}${formatClock(Math.abs(delta))})`, {
            zone: "center",
            durationMs: 60_000
          });
        } else if (press.mode === "volume") {
          const video = PlayerController.video;
          if (!video) return;
          const next = Math.min(1, Math.max(0, press.startVolume - dy / Math.max(1, rect.height * 0.6)));
          video.volume = next;
          video.muted = next === 0;
          this.showMobileFeedback(`${t("player_web_volume", {}, "Volume")} ${Math.round(next * 100)}%`, { zone: "right", durationMs: 900 });
        } else if (press.mode === "brightness") {
          const next = Math.min(1, Math.max(0.2, press.startBrightness - dy / Math.max(1, rect.height * 0.6)));
          this.webVideoBrightness = next;
          const video = PlayerController.video;
          if (video) video.style.filter = next >= 0.99 ? "" : `brightness(${next.toFixed(2)})`;
          this.showMobileFeedback(`${t("player_web_brightness", {}, "Brightness")} ${Math.round(next * 100)}%`, {
            zone: "left",
            durationMs: 900
          });
        }
      });

      const release = (event) => {
        if (!press || press.id !== event.pointerId) return;
        clearTimeout(press.longPressTimer);
        const current = press;
        press = null;
        if (current.mode === "hold") {
          void PlayerController.setPlaybackRate?.(current.previousRate || 1);
          this.mobileChrome?.querySelector(".pm-feedback")?.classList.remove("is-visible");
          return;
        }
        if (current.mode === "seek") {
          this.mobileChrome?.querySelector(".pm-feedback")?.classList.remove("is-visible");
          if (Number.isFinite(current.seekTarget)) this.seekPlaybackSeconds(current.seekTarget);
          this.syncWebPlayerChrome();
          this.scheduleMobileChromeHide();
          return;
        }
        if (current.mode) return;
        // Tap.
        if (this.mobilePlayerLocked) {
          this.mobileChrome?.classList.add("is-locked-hint");
          setTimeout(() => this.mobileChrome?.classList.remove("is-locked-hint"), 1800);
          return;
        }
        const now = Date.now();
        if (now - lastTapAt < DOUBLE_TAP_MS) {
          lastTapAt = 0;
          if (tapTimer) clearTimeout(tapTimer);
          tapTimer = null;
          doubleTap(event.clientX);
          return;
        }
        lastTapAt = now;
        if (tapTimer) clearTimeout(tapTimer);
        tapTimer = setTimeout(() => {
          tapTimer = null;
          if (this.isDialogOpen?.()) return;
          this.setMobileChromeVisible(!this.mobileChromeVisible);
        }, DOUBLE_TAP_MS);
      };
      surface.addEventListener("pointerup", release);
      surface.addEventListener("pointercancel", release);
      surface.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      surface.addEventListener("contextmenu", (event) => event.preventDefault());
    },

    cleanupWebPlayerChrome() {
      if (this.mobileChromeTicker) clearInterval(this.mobileChromeTicker);
      this.mobileChromeTicker = null;
      if (this.mobileChromeHideTimer) clearTimeout(this.mobileChromeHideTimer);
      this.mobileChromeHideTimer = null;
      if (this.mobileFeedbackTimer) clearTimeout(this.mobileFeedbackTimer);
      this.mobileFeedbackTimer = null;
      this.mobileChrome = null;
      this.mobileSeekDrag = null;
      this.mobilePlayerLocked = false;
      const video = PlayerController.video;
      if (video) video.style.filter = "";
      this.webVideoBrightness = 1;
    },

    /** Phones: start fullscreen from the tap that chose the stream (needs the gesture). */
    requestMobilePlayerFullscreen() {
      if (!isWebPhoneViewport()) return;
      const target = document.documentElement;
      void enterFullscreen(target).then((ok) => {
        if (!ok) return;
        try {
          globalThis.screen?.orientation?.lock?.("landscape")?.catch?.(() => {});
        } catch (_) {
          // Optional.
        }
      });
    }
  };
}
