// Builds dist-web/ (the browser / PWA target) from dist/.
//
// `npm run build` stays untouched for the TV packagers; this script only
// post-processes its output: a web index.html, both TV CSS class sets pruned,
// web/web.css appended, a PWA manifest + service worker, and web.env.js.
import { cp, mkdir, readFile, rm, writeFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";
import { readAppMetadata } from "./appMetadata.mjs";
import { pruneCssFileForPlatform } from "./pruneCssForPlatform.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "dist");
const outDir = path.join(rootDir, "dist-web");
const webDir = path.join(rootDir, "web");
const appName = "Nuvio";

const WEB_ENV_KEYS = [
  "NUVIO_WEB_PROXY_URL",
  "NUVIO_WEB_RELAY_URL",
  "NUVIO_WEB_PLUGIN_FETCH_URL",
  "NUVIO_WEB_SESSION_URL",
  "NUVIO_WEB_SYNC_MODE",
  "NUVIO_WEB_LOGOUT_URL",
  "NUVIO_WEB_BUILTIN_ADDON_URLS",
  "NUVIO_WEB_UPDATE_CHECK"
];

const TV_ONLY_FILES = [
  "appinfo.json",
  "assets/libs/webOSTV.js",
  "assets/runtime/webos-timezone-shim.js"
];

async function pathExists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch (_) {
    return false;
  }
}

function parseProperties(source) {
  const values = {};
  for (const rawLine of String(source || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator === -1) continue;
    values[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
  }
  return values;
}

async function readWebEnv() {
  const candidates = [path.join(webDir, "web.env"), path.join(webDir, "web.env.example")];
  let fileValues = {};
  for (const candidate of candidates) {
    if (await pathExists(candidate)) {
      fileValues = parseProperties(await readFile(candidate, "utf8"));
      console.log(`web env: ${path.relative(rootDir, candidate)}`);
      break;
    }
  }
  const values = {};
  for (const key of WEB_ENV_KEYS) {
    values[key] = String(process.env[key] ?? fileValues[key] ?? "");
  }
  return values;
}

export function buildWebEnvScript(values) {
  return `(function defineNuvioWebEnv() {\n  var root = typeof globalThis !== "undefined" ? globalThis : window;\n  root.__NUVIO_WEB__ = ${JSON.stringify(values, null, 2)};\n})();\n`;
}

async function hashFile(filePath) {
  const contents = await readFile(filePath);
  return createHash("sha1").update(contents).digest("hex").slice(0, 10);
}

async function packageWeb() {
  if (!(await pathExists(path.join(distDir, "app.bundle.js")))) {
    throw new Error("dist/app.bundle.js not found. Run `npm run build` first.");
  }
  const { version } = await readAppMetadata();

  console.log("staging web package...");
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  await cp(distDir, outDir, { recursive: true });
  for (const relativePath of TV_ONLY_FILES) {
    await rm(path.join(outDir, relativePath), { force: true });
  }

  console.log("pruning TV-only CSS and appending web/web.css...");
  const bundleCssPath = path.join(outDir, "css", "bundle.css");
  await pruneCssFileForPlatform(bundleCssPath, "web");
  const webCss = await readFile(path.join(webDir, "web.css"), "utf8");
  await writeFile(
    bundleCssPath,
    `${await readFile(bundleCssPath, "utf8")}\n\n/* web.css */\n${webCss}`
  );

  const bundleHash = await hashFile(path.join(outDir, "app.bundle.js"));
  const cssHash = await hashFile(bundleCssPath);
  const assetQuery = `v=${version}-${bundleHash}-${cssHash.slice(0, 4)}`;

  console.log("writing web.env.js, index.html, manifest and service worker...");
  const envValues = await readWebEnv();
  await writeFile(path.join(outDir, "web.env.js"), buildWebEnvScript(envValues));

  const indexTemplate = await readFile(path.join(webDir, "index.html"), "utf8");
  const indexHtml = indexTemplate
    .replace(/\{\{APP_NAME\}\}/g, appName)
    .replace(/\{\{ASSET_QUERY\}\}/g, assetQuery);
  await writeFile(path.join(outDir, "index.html"), indexHtml);

  await cp(path.join(webDir, "manifest.webmanifest"), path.join(outDir, "manifest.webmanifest"));
  await cp(path.join(webDir, "icons"), path.join(outDir, "icons"), { recursive: true });

  const precache = [
    "index.html",
    `app.bundle.js?${assetQuery}`,
    `core-js.bundle.js?${assetQuery}`,
    `css/bundle.css?${assetQuery}`,
    "boot-guard.js",
    "assets/runtime/legacy-features.js",
    "res/i18n/en.json",
    "manifest.webmanifest",
    "icons/icon-192.png",
    "icons/icon-512.png"
  ];
  const swTemplate = await readFile(path.join(webDir, "sw.js"), "utf8");
  const swSource = swTemplate
    .replace("{{CACHE_VERSION}}", `${version}-${bundleHash}`)
    .replace("{{PRECACHE}}", JSON.stringify(precache));
  await writeFile(path.join(outDir, "sw.js"), swSource);

  await writeFile(
    path.join(outDir, "web-build.json"),
    `${JSON.stringify({ version, bundleHash, assetQuery, builtAt: new Date().toISOString() }, null, 2)}\n`
  );
  console.log(`\nweb package ready in: ${outDir}`);
}

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;

if (isMainModule) {
  packageWeb().catch((error) => {
    console.error("\nweb packaging failed:");
    console.error(error);
    process.exit(1);
  });
}
