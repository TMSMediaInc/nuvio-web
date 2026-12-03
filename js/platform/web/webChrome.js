import { Platform } from "../index.js";
import { I18n } from "../../i18n/index.js";
import { isWebDesktopViewport, isWebMobileUi, isWebPhoneViewport } from "./webLayout.js";

// Browser chrome the TV app never needed: a back button on pushed screens
// (a TV has a Back key, a browser tab does not) and a floating bottom tab
// bar in place of the TV sidebar. The whole web build uses the NuvioMobile
// layout on every screen size; this module also keeps the viewport classes
// (`web-mobile`, `web-phone`, `web-wide`, `web-desktop`) on <html> current.
//
// `Router` and the sidebar items are injected by app.js so this module does
// not pull the navigation stack into the platform layer.

const ROOT_ROUTES = new Set(["home", "search", "library", "settings", "discover"]);
const NO_BACK_ROUTES = new Set([
  "home",
  "player",
  "account",
  "experienceModeSelection",
  "profileSelection"
]);

const BACK_ICON =
  '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path fill="currentColor" d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/></svg>';

function escapeHtml(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]
  );
}

let installed = null;

export function installWebChrome({
  Router,
  items = [],
  iconMarkup = () => "",
  itemLabel = (item) => item?.labelKey || ""
} = {}) {
  if (!Platform.isWeb() || installed || !Router || !globalThis.document) {
    return installed;
  }
  const document = globalThis.document;
  const root = document.createElement("div");
  root.id = "webChrome";
  root.className = "web-chrome";
  root.innerHTML = `
    <button type="button" id="webBackButton" class="web-back-button" aria-label="${escapeHtml(I18n.t("player_go_back", {}, { fallback: "Back" }))}" hidden>${BACK_ICON}</button>
    <nav id="webTabBar" class="web-tab-bar" aria-label="${escapeHtml(I18n.t("sidebar.home", {}, { fallback: "Home" }))}" hidden>
      ${items
        .map(
          (item) => `
        <button type="button" class="web-tab-bar-item" data-route="${escapeHtml(item.route)}" aria-label="${escapeHtml(itemLabel(item))}">
          <span class="web-tab-bar-icon">${iconMarkup(item, "web-tab-bar-svg")}</span>
          <span class="web-tab-bar-label">${escapeHtml(itemLabel(item))}</span>
        </button>`
        )
        .join("")}
    </nav>`;
  document.body.appendChild(root);

  const backButton = root.querySelector("#webBackButton");
  const tabBar = root.querySelector("#webTabBar");

  const stop = (event) => {
    event.preventDefault();
    event.stopPropagation();
  };
  backButton.addEventListener("pointerdown", stop);
  backButton.addEventListener("click", (event) => {
    stop(event);
    void Router.back();
  });
  tabBar.querySelectorAll(".web-tab-bar-item").forEach((button) => {
    button.addEventListener("pointerdown", stop);
    button.addEventListener("click", (event) => {
      stop(event);
      const route = button.dataset.route;
      if (!route) return;
      if (Router.getCurrent() === route) {
        const screen = Router.getCurrentScreen?.();
        screen?.container
          ?.querySelector?.(".home-main, .screen-scroll, [data-scroll-root]")
          ?.scrollTo?.({ top: 0, behavior: "smooth" });
        return;
      }
      void Router.navigate(route);
    });
  });

  let lastRoute = null;
  function sync() {
    const route = String(Router.getCurrent?.() || "");
    const phone = isWebPhoneViewport();
    const classes = document.documentElement.classList;
    // The mobile layout on every size; "wide" and "desktop" only scale it up.
    classes.toggle("web-mobile", isWebMobileUi());
    classes.toggle("web-phone", phone);
    classes.toggle("web-wide", !phone);
    classes.toggle("web-desktop", isWebDesktopViewport());
    // Root tabs on a phone are reached from the tab bar, as in the mobile app.
    const showBack = Boolean(route) && !NO_BACK_ROUTES.has(route) && !ROOT_ROUTES.has(route);
    backButton.hidden = !showBack;
    const showTabs = ROOT_ROUTES.has(route);
    tabBar.hidden = !showTabs;
    document.documentElement.classList.toggle("web-tabbar-visible", showTabs);
    document.documentElement.classList.toggle("web-back-visible", showBack);
    // A reload reopens this screen (the router keeps the last restorable route).
    if (route && route !== lastRoute) {
      try {
        Router.persistWebOsResumeRoute?.(route, Router.currentParams || {});
      } catch (_) {
        // Storage may be unavailable (private mode).
      }
    }
    tabBar.querySelectorAll(".web-tab-bar-item").forEach((button) => {
      button.classList.toggle("selected", button.dataset.route === route);
      // Translations load after the chrome is installed: refresh the labels.
      const item = items.find((candidate) => candidate.route === button.dataset.route);
      const label = item ? String(itemLabel(item) || "") : "";
      const labelNode = button.querySelector(".web-tab-bar-label");
      if (label && labelNode && labelNode.textContent !== label) {
        labelNode.textContent = label;
        button.setAttribute("aria-label", label);
      }
    });
    lastRoute = route;
  }

  // Route changes have no event: wrap the navigation entry points and keep a
  // cheap poll as the safety net (screens also change route on their own).
  for (const method of ["navigate", "back", "replace"]) {
    const original = Router[method];
    if (typeof original !== "function") continue;
    Router[method] = function wrapped(...args) {
      const result = original.apply(this, args);
      Promise.resolve(result).then(sync, sync);
      return result;
    };
  }
  globalThis.addEventListener("popstate", () => setTimeout(sync, 0));
  globalThis.addEventListener("resize", sync);
  const timer = setInterval(() => {
    if (
      String(Router.getCurrent?.() || "") !== lastRoute ||
      document.documentElement.classList.contains("web-phone") !== isWebPhoneViewport() ||
      document.documentElement.classList.contains("web-desktop") !== isWebDesktopViewport()
    )
      sync();
  }, 400);
  sync();

  installed = {
    sync,
    destroy() {
      clearInterval(timer);
      root.remove();
      installed = null;
    }
  };
  return installed;
}
