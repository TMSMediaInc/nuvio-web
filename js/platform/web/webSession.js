import { Platform } from "../index.js";
import { getWebConfig } from "./webConfig.js";
import { SessionStore } from "../../core/storage/sessionStore.js";
import { ServerConfigurationStore } from "../../data/local/serverConfigurationStore.js";

// The Nuvio Web server already authenticated the browser with the family
// password (httpOnly cookie). Before AuthManager boots, exchange that cookie
// for the token pair the upstream sync services expect and point the app's
// "custom server" configuration at this origin, so watch progress, watched
// items and the add-on list sync without a Nuvio cloud account.

let seedPromise = null;

/** True when the web build signs in to the Nuvio cloud account like the TV apps. */
export function isCloudSyncMode() {
  return Platform.isWeb() && getWebConfig().syncMode === "cloud";
}

/**
 * Cloud mode on a browser that previously ran local mode: drop the "custom
 * server" configuration that pointed at this origin and the tokens it issued,
 * so AuthManager boots against the official backend instead.
 */
export function resetLocalSyncState() {
  if (!isCloudSyncMode()) {
    return false;
  }
  const active = ServerConfigurationStore.getActive();
  const origin = String(globalThis.location?.origin || "").toLowerCase();
  const backend = String(active?.backendUrl || "").toLowerCase();
  if (active?.isCustom && origin && backend.startsWith(origin)) {
    ServerConfigurationStore.useOfficial();
    SessionStore.clear();
    return true;
  }
  return false;
}

export function seedWebSession() {
  if (!Platform.isWeb() || isCloudSyncMode()) {
    return Promise.resolve(false);
  }
  const { sessionUrl } = getWebConfig();
  if (!sessionUrl) {
    return Promise.resolve(false);
  }
  if (!seedPromise) {
    seedPromise = (async () => {
      let response;
      try {
        response = await fetch(sessionUrl, { credentials: "include", cache: "no-store" });
      } catch (error) {
        console.warn("[web] session endpoint unreachable", error);
        return false;
      }
      if (response.status === 401) {
        redirectToLogin();
        return false;
      }
      if (!response.ok) {
        console.warn("[web] session endpoint failed", response.status);
        return false;
      }
      const data = await response.json();
      const saved = ServerConfigurationStore.saveCustom({
        backendUrl: data.backend_url,
        publishableKey: data.publishable_key,
        capabilities: { emailPasswordAuth: true, tvLogin: false, watchParty: false },
        isCustom: true
      });
      if (!saved) {
        console.warn("[web] could not store the server configuration");
        return false;
      }
      SessionStore.accessToken = data.access_token;
      SessionStore.refreshToken = data.refresh_token;
      SessionStore.isAnonymousSession = false;
      return true;
    })();
  }
  return seedPromise;
}

export function redirectToLogin() {
  const next = encodeURIComponent(
    `${globalThis.location?.pathname || "/"}${globalThis.location?.search || ""}`
  );
  globalThis.location?.assign?.(`/login?next=${next}`);
}

export async function logoutWebSession() {
  const { logoutUrl } = getWebConfig();
  if (!logoutUrl) {
    return false;
  }
  try {
    SessionStore.clear();
    await fetch(logoutUrl, { method: "POST", credentials: "include" });
  } catch (_) {
    // The cookie is cleared server-side on the next request anyway.
  }
  globalThis.location?.assign?.("/login");
  return true;
}
