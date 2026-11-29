import { getWebConfig } from "./webConfig.js";

// Plugin network transport for the web target. Plugins still run in the
// QuickJS worker; only their fetch() bridge changes: the main thread POSTs the
// validated payload to the Nuvio Web server (`${pluginFetchUrl}/fetch`, same
// origin, session cookie attached) instead of the Tizen loopback service or
// the webOS Luna service. The server answers with the same shape as
// services/plugin-http.cjs, so PluginServiceClient needs no web-specific code.

const PLUGIN_SERVICE_NAME = "nuvio-plugin-network";
const PLUGIN_PROTOCOL_VERSION = 1;
const HEALTH_TIMEOUT_MS = 5000;
const MANAGEMENT_TIMEOUT_MS = 5000;
const CANCEL_TIMEOUT_MS = 2000;
const DEFAULT_FETCH_TIMEOUT_MS = 30000;

function baseUrl() {
  return String(getWebConfig().pluginFetchUrl || "").replace(/\/+$/, "");
}

function createAbortError() {
  if (typeof DOMException === "function") {
    return new DOMException("The user aborted a request.", "AbortError");
  }
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

async function request(path, { method = "GET", payload, timeoutMs = 30000, signal } = {}) {
  const base = baseUrl();
  if (!base) throw new Error("Web plugin service is not configured");
  if (signal?.aborted) throw createAbortError();
  const controller = new AbortController();
  let abortedByCaller = false;
  const abort = () => {
    abortedByCaller = true;
    controller.abort();
  };
  signal?.addEventListener?.("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(), Math.max(1, Number(timeoutMs) || 30000));
  try {
    const response = await fetch(`${base}/${path}`, {
      method,
      credentials: "include",
      cache: "no-store",
      ...(payload !== undefined
        ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }
        : {}),
      signal: controller.signal
    });
    const result = await response.json().catch(() => ({}));
    if (response.status === 401) {
      throw new Error("Nuvio Web session expired; sign in again to use plugins");
    }
    if (!response.ok || result?.returnValue === false) {
      throw new Error(
        result?.errorText || result?.error || `Web plugin service HTTP ${response.status}`
      );
    }
    return result;
  } catch (error) {
    if (abortedByCaller) throw createAbortError();
    if (error?.name === "AbortError") {
      throw new Error(`Web plugin service ${path} request timed out`, { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.("abort", abort);
  }
}

export const WebPluginService = {
  isAvailable() {
    return Boolean(baseUrl());
  },

  async health() {
    const payload = await request("health", { timeoutMs: HEALTH_TIMEOUT_MS });
    if (
      payload?.returnValue !== true ||
      payload?.service !== PLUGIN_SERVICE_NAME ||
      Number(payload?.protocolVersion || 0) !== PLUGIN_PROTOCOL_VERSION
    ) {
      throw new Error("Web plugin service health is incompatible");
    }
    return { returnValue: true, status: "success", baseUrl: baseUrl(), ...payload };
  },

  // The TV adapters start a packaged service; the web server is always
  // running, so readiness is just a health probe.
  ensureStarted() {
    return this.health().then(
      (health) => ({ status: "success", started: false, ...health }),
      (error) => ({ status: "error", detail: String(error?.message || error) })
    );
  },

  capabilities() {
    return request("capabilities", { timeoutMs: MANAGEMENT_TIMEOUT_MS });
  },

  diagnostics() {
    return request("diagnostics", { timeoutMs: MANAGEMENT_TIMEOUT_MS });
  },

  fetch(payload, { timeoutMs = DEFAULT_FETCH_TIMEOUT_MS, signal } = {}) {
    return request("fetch", { method: "POST", payload, timeoutMs, signal });
  },

  cancel(payload) {
    return request("cancel", {
      method: "POST",
      payload: { requestId: String(payload?.requestId || "") },
      timeoutMs: CANCEL_TIMEOUT_MS
    }).catch(() => false);
  },

  clearCache() {
    return request("cache/clear", {
      method: "POST",
      payload: {},
      timeoutMs: MANAGEMENT_TIMEOUT_MS
    });
  }
};
