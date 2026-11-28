// Minimal static server for dist-web/ (the browser / PWA target) during
// development. No companion media runtime, no proxy: features that need the
// Nuvio Web server (server/) stay off, exactly as web.env.js configures them.
// web/dev-fixtures (a local test add-on + sample media) is served under /dev/.
import http from "node:http";
import path from "node:path";
import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const webDir = path.join(rootDir, "dist-web");
const fixturesDir = path.join(rootDir, "web", "dev-fixtures");
const host = process.env.HOST || "127.0.0.1";
const port = Number(process.env.PORT || 4174);

const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".xml": "application/xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".mp4": "video/mp4",
  ".mkv": "video/x-matroska",
  ".m3u8": "application/vnd.apple.mpegurl",
  ".vtt": "text/vtt; charset=utf-8",
  ".srt": "application/x-subrip"
};

function resolveRequestPath(urlPathname) {
  let pathname;
  try {
    pathname = decodeURIComponent(String(urlPathname || "/"));
  } catch (_) {
    return null;
  }
  if (pathname === "/") {
    pathname = "/index.html";
  }
  const normalized = path.posix.normalize(pathname);
  if (normalized.split("/").some((segment) => segment.startsWith(".") && segment !== ".")) {
    return null;
  }
  const isFixture = normalized.startsWith("/dev/");
  const rootForPath = isFixture ? fixturesDir : webDir;
  const relativePath = (isFixture ? normalized.slice("/dev/".length) : normalized).replace(
    /^\/+/,
    ""
  );
  const resolved = path.resolve(rootForPath, relativePath);
  if (resolved !== rootForPath && !resolved.startsWith(rootForPath + path.sep)) {
    return null;
  }
  return resolved;
}

function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || ""));
  if (!match || (!match[1] && !match[2])) {
    return null;
  }
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return { start, end };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const filePath = resolveRequestPath(url.pathname);
  if (!filePath) {
    res.writeHead(400);
    res.end("Bad request");
    return;
  }
  const fileStat = await stat(filePath).catch(() => null);
  if (!fileStat?.isFile()) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  const extension = path.extname(filePath).toLowerCase();
  const headers = {
    "Content-Type": mimeTypes[extension] || "application/octet-stream",
    "Cache-Control": "no-store",
    "Service-Worker-Allowed": "/",
    "Accept-Ranges": "bytes",
    // Fixtures double as a cross-origin add-on when the app is opened via 127.0.0.1.
    "Access-Control-Allow-Origin": "*"
  };
  const contents = await readFile(filePath);
  const range = parseRange(req.headers.range, contents.length);
  if (range) {
    if (range.start > range.end || range.start >= contents.length) {
      res.writeHead(416, { "Content-Range": `bytes */${contents.length}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      ...headers,
      "Content-Range": `bytes ${range.start}-${range.end}/${contents.length}`,
      "Content-Length": range.end - range.start + 1
    });
    res.end(contents.subarray(range.start, range.end + 1));
    return;
  }
  res.writeHead(200, { ...headers, "Content-Length": contents.length });
  res.end(contents);
});

server.listen(port, host, () => {
  console.log(`Serving Nuvio Web from ${webDir}`);
  console.log(`Dev fixtures from ${fixturesDir} at /dev/`);
  console.log(`Local URL: http://${host}:${port}/`);
});
