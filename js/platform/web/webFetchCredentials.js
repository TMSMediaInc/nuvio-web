// Upstream fetches media probes, artwork and logos with `credentials: "omit"`
// (TV WebViews have no session cookie to send). On the web target those same
// requests may hit the Nuvio Web server, which needs the session cookie, so
// same-origin requests get `credentials: "include"` instead.

function isSameOrigin(input) {
  try {
    const url = input instanceof Request ? input.url : String(input);
    return new URL(url, globalThis.location?.href).origin === globalThis.location?.origin;
  } catch (_) {
    return false;
  }
}

export function installWebFetchCredentials(scope = globalThis) {
  const original = scope.fetch;
  if (typeof original !== "function" || original.__nuvioWebCredentials) {
    return;
  }
  const wrapped = function nuvioWebFetch(input, init) {
    if (init && init.credentials === "omit" && isSameOrigin(input)) {
      return original.call(this, input, { ...init, credentials: "include" });
    }
    return original.call(this, input, init);
  };
  wrapped.__nuvioWebCredentials = true;
  scope.fetch = wrapped;
}
