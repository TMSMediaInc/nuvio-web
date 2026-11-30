// The web target wraps the global fetch for three things TV WebViews never
// needed:
//
// 1. Upstream fetches media probes, artwork and logos with `credentials:
//    "omit"`; on the web those same requests may hit the Nuvio Web server,
//    which needs the session cookie, so same-origin requests get
//    `credentials: "include"` instead.
// 2. When the family-password session has expired every same-origin API
//    answers 401. Nothing upstream expects that, so the page goes to /login
//    (once) instead of showing empty rows.
// 3. TV WebViews are CORS-exempt; a browser is not. Third-party integrations
//    (Trakt, SIMKL, MDBList, Debrid, skip-intro, ratings…) call their APIs
//    directly; when the browser refuses (a TypeError before any response),
//    the request is retried through the same-origin /proxy, which forwards
//    the API headers the app attached.

const BODYLESS_METHODS = new Set(["GET", "HEAD"]);
let redirecting = false;

function requestUrl(input) {
  return input instanceof Request ? input.url : String(input);
}

function parseUrl(input) {
  try {
    return new URL(requestUrl(input), globalThis.location?.href);
  } catch (_) {
    return null;
  }
}

function isSameOrigin(input) {
  const url = parseUrl(input);
  return Boolean(url && url.origin === globalThis.location?.origin);
}

function isSupabaseBackend(url) {
  const env = globalThis.__NUVIO_ENV__ || {};
  const origins = [env.NUVIO_SUPABASE_URL, env.NUVIO_SUPABASE_FALLBACK_URL]
    .map((value) => {
      try {
        return new URL(String(value || "")).origin;
      } catch (_) {
        return "";
      }
    })
    .filter(Boolean);
  return (
    origins.includes(url.origin) || /\/(?:rest|auth|storage|functions)\/v1\//.test(url.pathname)
  );
}

function proxyBase() {
  const value = String(globalThis.__NUVIO_WEB__?.NUVIO_WEB_PROXY_URL || "").trim();
  if (!value) {
    return "";
  }
  return value.includes("?") ? value : `${value}?url=`;
}

export function shouldRetryThroughProxy(input, init = {}) {
  const url = parseUrl(input);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
    return false;
  }
  if (url.origin === globalThis.location?.origin || isSupabaseBackend(url)) {
    return false;
  }
  const method = String(
    init?.method || (input instanceof Request ? input.method : "GET") || "GET"
  ).toUpperCase();
  if (!BODYLESS_METHODS.has(method) && !["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
    return false;
  }
  if (init?.body && typeof init.body !== "string" && !(init.body instanceof URLSearchParams)) {
    // Streams, FormData and blobs are not replayed.
    return false;
  }
  return Boolean(proxyBase());
}

function buildProxyRequest(input, init = {}) {
  const url = requestUrl(input);
  const headers = new Headers(
    init?.headers || (input instanceof Request ? input.headers : undefined)
  );
  const method = String(
    init?.method || (input instanceof Request ? input.method : "GET") || "GET"
  ).toUpperCase();
  const proxied = `${proxyBase()}${encodeURIComponent(url)}`;
  const { redirect: _redirect, mode: _mode, ...rest } = init || {};
  return [
    proxied,
    {
      ...rest,
      method,
      headers,
      body: init?.body instanceof URLSearchParams ? init.body.toString() : init?.body,
      credentials: "include"
    }
  ];
}

function redirectToLoginOnce() {
  if (redirecting) {
    return;
  }
  redirecting = true;
  const next = encodeURIComponent(
    `${globalThis.location?.pathname || "/"}${globalThis.location?.search || ""}`
  );
  globalThis.location?.assign?.(`/login?next=${next}`);
}

function isSessionGatedResponse(input, response) {
  if (!response || response.status !== 401 || !isSameOrigin(input)) {
    return false;
  }
  const url = parseUrl(input);
  const pathname = url?.pathname || "";
  // Nuvio account endpoints and the login form itself answer 401 for their
  // own reasons; only the Nuvio Web session gate sends the page to /login.
  return !/^\/(?:auth\/v1\/|login|logout|api\/session)/.test(pathname);
}

export function installWebFetchCredentials(scope = globalThis) {
  const original = scope.fetch;
  if (typeof original !== "function" || original.__nuvioWebCredentials) {
    return;
  }
  const wrapped = async function nuvioWebFetch(input, init) {
    const effectiveInit =
      init && init.credentials === "omit" && isSameOrigin(input)
        ? { ...init, credentials: "include" }
        : init;
    let response;
    try {
      response = await original.call(this, input, effectiveInit);
    } catch (error) {
      if (
        !(error instanceof TypeError) ||
        effectiveInit?.signal?.aborted ||
        !shouldRetryThroughProxy(input, effectiveInit)
      ) {
        throw error;
      }
      const [proxiedUrl, proxiedInit] = buildProxyRequest(input, effectiveInit);
      response = await original.call(this, proxiedUrl, proxiedInit);
    }
    if (isSessionGatedResponse(input, response)) {
      redirectToLoginOnce();
    }
    return response;
  };
  wrapped.__nuvioWebCredentials = true;
  scope.fetch = wrapped;
}
