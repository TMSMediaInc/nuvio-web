/* Nuvio Web service worker: caches the app shell only. Media, relay, proxy,
   add-on and API responses are never cached here. */
const CACHE_NAME = "nuvio-web-{{CACHE_VERSION}}";
const PRECACHE_URLS = {{PRECACHE}};
const BYPASS_PREFIXES = [
  "/media/",
  "/relay/",
  "/proxy",
  "/addon/",
  "/rest/",
  "/auth/",
  "/api/",
  "/upload/",
  "/plugin/",
  "/tracks/",
  "/subtitles",
  "/login",
  "/logout",
  "/.well-known/",
  "/web.env.js",
  "/nuvio.env.js",
  "/web-build.json"
];
const SHELL_PATTERN = /\.(?:js|css|json|png|svg|webp|woff2?|ttf|wasm|html|webmanifest)$/i;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

function isBypassed(url) {
  return BYPASS_PREFIXES.some((prefix) => url.pathname.startsWith(prefix));
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET" || request.headers.has("range")) {
    return;
  }
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || isBypassed(url)) {
    return;
  }

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const isShellIndex =
            response.ok && !response.redirected && (url.pathname === "/" || url.pathname.endsWith("/index.html"));
          if (isShellIndex) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put("index.html", copy));
          }
          return response;
        })
        .catch(() => caches.match("index.html"))
    );
    return;
  }

  if (!SHELL_PATTERN.test(url.pathname)) {
    return;
  }
  event.respondWith(
    caches.match(request).then(
      (hit) =>
        hit ||
        fetch(request).then((response) => {
          if (response.ok && !response.redirected && response.type === "basic") {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
    )
  );
});
