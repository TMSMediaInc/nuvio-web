# Nuvio Web — Plan (Phase 0 output)

Self-hosted, password-protected browser version of Nuvio TV for home videos, served from a
home Proxmox box at `https://watch.nmkucher.com` through a Cloudflare Tunnel.

Upstream: https://github.com/NuvioMedia/NuvioTVSmart (GPL-3.0, kept; this fork stays GPL-3.0).
Recon was done on commit `fe66ef9` (v1.5.0, 2026-11-28), full history fetched.

---

## Status

| Phase               | State                         | Where                                                                                                       |
| ------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 0 Recon             | done                          | this file                                                                                                   |
| 1 Web target        | done (`feat(web)` commit)     | `web/`, `js/platform/web/`, `scripts/package-web.mjs`                                                       |
| 2 Backend           | done (`feat(server)` commit)  | `server/` (Fastify + TS), `Dockerfile`                                                                      |
| 3 Uploads & library | done (`feat(library)` commit) | Home Videos screen, `server/src/lib/{uploads,jobs,processing}.ts`, `server/src/routes/{uploads,library}.ts` |
| 4 Deployment        | done (`feat(deploy)` commit)  | `deploy/` (compose with tunnel/caddy profiles, LXC setup, backup, update, README)                           |
| 5 Verify            | done (`feat(verify)` commit)  | `deploy/verify.sh`, `README-web.md`, Docker image built and verified locally                                |

Phase 5 notes: `deploy/verify.sh` is the checklist as curl proofs (public surface, 401s on
every private route, cookie flags, open-proxy guards, chunked upload protocol with resume, upload →
convert → play → download → delete, logout revocation, login rate limit); it passed 59/59 against
the production image run locally (Docker Desktop turned out to be installed). Also verified: a
100 MB upload in three chunks, an iPhone-style HEVC `.mov` converted to H.264 with its QuickTime
recording date, the import CLI inside the container, and a plugin repository whose scraper ran in
the Worker/QuickJS sandbox through the server fetch bridge (`web/dev-fixtures/plugins/`). Fixes
found by the checks: logout now revokes the session server-side (`revoked_sessions`), scalar RPC
results are sent as JSON (plugin sync pull was failing on `get_sync_owner`). Not verified on real
devices: iOS Safari, Android Chrome, desktop Safari and Firefox (no simulator/driver here); the
Cloudflare Tunnel itself (needs the Proxmox host). `README-web.md` is the family guide.

Phase 4 notes: `deploy/docker-compose.yml` runs the app plus an optional `cloudflared`
(`COMPOSE_PROFILES=tunnel`) or `caddy` (`caddy`) service; Tailscale needs no profile. Cloudflare's
own docs (checked 2026-11-29) say Tunnel public hostnames on free plans fall under the video
restriction and only private (WARP) routes are exempt, so `deploy/README.md` documents the Caddy
and Tailscale paths as the compliant choices. `backup.sh` snapshots SQLite through the container
(`server/src/cli/backup-db.ts`) and rsyncs originals + thumbs; `update.sh` pulls and rebuilds; the
upstream merge recipe is in the README. The image itself is still untested (no Docker locally).

Phase 3 notes: uploads are resumable (≤40 MiB chunks, `PATCH /api/uploads/:id` with
`Upload-Offset`, sessions kept 48 h under `DATA_PATH/uploads`); `complete` creates the video and
queues a `convert` job (ffprobe → thumbnail → H.264/AAC MP4 unless the original already plays in
browsers). The Home Videos screen (web only, `js/ui/screens/homeVideos/`) does drag-and-drop
uploads, albums, metadata edits, covers, delete, reconvert and download; the detail screen shows a
Download button for `hv:` titles. Prettier is run with `npx prettier --write` on touched files.

Phase 2 notes: the web app seeds its sync tokens from the cookie session (`/api/session`) and
talks the Supabase-compatible subset in `server/src/routes/sync.ts`; stock TV apps use the same
endpoints via Account → Connect to custom server. The stream relay decides direct / remux / HLS per
source (`/relay/probe`), and the client reads that decision in `js/platform/web/webPlaybackProxy.js`.
Not done yet: embedded-subtitle extraction from third-party MKV streams, profile PINs over the sync
API, and the Jellyfin façade (optional).

## 0. TL;DR of the recon

The job is smaller and differently shaped than the brief assumes:

1. **A `browser` platform already exists and works.** `js/platform/index.js:55-85` falls back to
   `browserAdapter` whenever no Tizen/webOS global is present. I built the stock app
   (`npm install && npm run build && npm run serve`) and opened it in a desktop browser: it boots,
   loads the default Cinemeta catalogs, Home/Detail render, arrow keys + Enter navigate, Escape and
   the browser Back button go back. **webOS playback is already HTML5 `<video>` + hls.js + dash.js**;
   Samsung AVPlay code is inert off-Tizen. So "replace the TV player" is mostly done upstream.
2. **What is broken/missing on the web today:** mouse hover/click on Detail, Stream and Player
   screens (the pointer code is hard-gated to webOS in `focusEngine.js:82-88,305,326,356`), no
   touch, no fullscreen, no Space/F/M shortcuts, a fixed 1920-px TV layout that overflows on phones,
   a Nuvio-cloud QR sign-in gate on first boot, and **CORS**: TV WebViews are CORS-exempt, browsers
   are not, so third-party add-ons, subtitles and range probes need a same-origin proxy.
3. **The hard parts are the TV companion Node services, not the TV APIs.** Torrents (EngineFS),
   header-injecting playback proxy, embedded MKV subtitle/track extraction, DTS transcoding and the
   plugin HTTP egress all live in bundled local Node services on `127.0.0.1:2710-2721`. Our backend
   replaces the ones we want (proxy, tracks, relay, plugin egress) and we show "not supported in the
   browser" for torrents.
4. **Plugins run in the browser already, sandboxed.** A Nuvio "plugin" is a JS scraper executed in
   **QuickJS compiled to WebAssembly inside a Web Worker**; the Node "PluginService" on TVs is only
   a CORS-free HTTP fetcher. For web we keep that exact runtime and swap the fetch transport for
   our server. **No plugin code needs to run on the server** (details in §6).
5. **Upstream already has a self-hosted backend contract.** Account → "Connect to custom server"
   fetches `https://<host>/.well-known/nuvio` and then talks a Supabase-compatible HTTP subset
   (`/auth/v1/token`, `/rest/v1/rpc/<fn>`). Implementing that subset in our backend gives
   cross-device resume for the web app **and** lets a stock Samsung/LG Nuvio app point at our
   server later, with no TV code changes (§5).

---

## 1. How the app works today (facts, with file references)

### Boot

`index.html` → `assets/runtime/legacy-features.js` → inline Tizen sniff (sets
`__NUVIO_PLATFORM__="tizen"` + 1920×1080 viewport only on Tizen) → `boot-guard.js`
(error overlay + compatibility gate; the gate only runs for `webos`/`tizen`, never in a browser) →
`core-js.bundle.js` (Chrome 56 polyfills) → `nuvio.env.js` (generated from `local.properties`,
whitelist in `scripts/envProperties.mjs`) → `app.bundle.js` (`js/app.js`, esbuild IIFE).

`bootstrapApp()` (`js/app.js:852-938`): `renderAppShell` → `Platform.init()` →
`applyPerformanceMode` → `I18n.init` → `Router.init` + `PlayerController.init` → `FocusEngine.init`
→ TV lifecycle hooks (each early-returns off-platform) → `AuthManager.bootstrap()` → route to
`authQrSignIn` / `profileSelection` / `home`.

### Platform layer

`ADAPTERS = {browser, webos, tizen}`; duck-typed interface
`{name, init?, exitApp, isBackEvent, normalizeKey, getDeviceLabel, getCapabilities, prepareVideoElement?}`.
346 `Platform.isTizen()/isWebOS()` call sites in 108 files; 8 `isBrowser()` sites. Only 10 files
touch `tizen.*`/`webapis.*` directly and 9 touch `webOS*`/`PalmSystem`; everything else goes through
facades (`TizenCapabilities`, `WebOsLunaService`, companion-service helpers) that already return
"unavailable" in a browser.

### Build

`scripts/build.mjs` is platform-neutral (no per-platform flag): emits `dist/` with
`app.bundle.js` (target chrome56), `core-js.bundle.js`, `css/bundle.css` (PostCSS: autoprefixer,
legacy `clamp()`→px fallbacks for 1920×1080, cssnano), `i18n/*.json`, `assets/`, `res/`,
`nuvio.env.js`, `youtube-proxy.html`. Platform specialisation happens in the packagers
(`scripts/package-tizen.mjs`, `scripts/package-webos.mjs`): they stage `dist/`, write their own
`index.html` that hard-sets `__NUVIO_PLATFORM__`, and prune the other platform's CSS classes
(`scripts/pruneCssForPlatform.mjs`). Dev: `npm run serve` (port 4173) serves `dist/` over the repo
root and even spawns the webOS media runtime to proxy `/tracks/*`.

### Routing / back

In-memory `Router` singleton with a route stack; it mirrors every navigation into
`history.pushState` **without changing the URL** and consumes `popstate`
(`js/ui/navigation/routerMethods-01/02/03`). Back = `FocusEngine.handleBack` →
`screen.consumeBackRequest()` → `Router.back()` → `history.back()`. On Home, Back calls
`Platform.exitApp()` → `window.close()` (no-op in browsers). No hash/URL routing, so reload loses
the route.

### Input

One capture-phase `keydown` dispatcher (`js/ui/navigation/focusEngine.js:129-186`) normalises keys
via `js/platform/sharedKeys.js` and forwards `{keyCode,…}` to the active screen; 29 screens switch on
raw TV key codes. Escape and Backspace are already Back. Player letter keys exist: **S** subtitles,
**T** audio, **C** sources, **E** episodes, **P** pause, **R** reload; Home **L** cycles layout.
Pointer hover-to-focus + click are implemented centrally (`focusEngine.js:251-398`) with screen
hooks `onPointerFocus/onPointerActivate` on Detail/Stream/Player/Cast — but only bound when
`Platform.isWebOS()` (Magic Remote). Home/Settings/Library/Discover/dialogs bind their own `click`
handlers unconditionally, which is why clicking posters already works on desktop. Zero touch code,
zero `:hover` CSS.

### Layout

`#app/.screen` = `100vw × 100vh`, body `overflow:hidden`; ~6,100 px literals; root tokens are
`clamp(px, vw, px)` with TV minimums (buttons ≥54px, body text ≥18px). Media queries only for
1100–2600 px TV breakpoints. Verified: 1366×768 looks right; 375×812 overflows badly.

### Player

`PlayerController` (`js/core/player/playerController*.js`) owns `<video id="videoPlayer">`;
engine ladder for non-Tizen (`playerControllerMethods-12:8-127`): HLS → hls.js/native-hls, DASH →
native-dash/dash.js, everything else → native `<video>`. Events are real HTML5 media events.
Click-to-seek on the progress bar exists (`playerScreenMethods-69:156-170`). Subtitles: SRT→VTT
conversion exists (`-42:128-142`), a portable DOM overlay renderer exists but is TV-gated
(`-55:37`; desktop currently uses native `<track>`), ASS via ass.js, bitmap PGS decode via WASM but
packet extraction is server-only. No `requestFullscreen` anywhere; no `MediaSource.isTypeSupported`
codec gating; custom stream headers (`behaviorHints.proxyHeaders`) go through a local `/proxy/` on
TVs and are dropped on web.

### Storage

100% `localStorage` JSON (`js/core/storage/localStore.js`), profile-scoped envelopes
(`js/data/local/profileScopedStore.js`), three IndexedDB caches with fallbacks. **No TV storage API
to replace.** Watch progress (`watchProgressStore.js`) is saved locally every 90 s and flushed on
stop/seek/pagehide, then pushed to Supabase RPCs `sync_push_watch_progress` etc. only when
`AuthManager.isAuthenticated`.

### Add-ons

Stremio v3 protocol (`/manifest.json`, `/catalog/{type}/{id}[/skip=N|/{extra}].json`,
`/meta/{type}/{id}.json`, `/stream/{type}/{id}.json`, `/subtitles/…`). Installed list in
`localStorage` (`installedAddonUrls`, defaults Cinemeta + OpenSubtitles). **No built-in/protected
add-on flag exists.** Every add-on request funnels through `httpRequest()` →
`fetchWithBackendRetry` (`js/core/network/httpClient.js:106-135`), with a precedent interceptor
(`fetchViaWebOsSupabaseProxy`) that is the exact hook for a same-origin proxy. On TVs there is no
on-TV install UI; add-ons are managed from a phone page (`?addonsRemote=1` bootstrap).

### Plugins and EngineFS (exact execution model)

See §6.

---

## 2. TV-only dependency inventory and web replacements

| API / service                                                                                                                            | Used in                                                                                                       | Purpose                                                                   | Web replacement                                                                                                                                                                                                                                                       | Risk |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| `webapis.avplay` / `<object id=avPlayerObject>`                                                                                          | `platformAvplayEngine.js`, `playerControllerMethods-03..11`, ~45 player screen files                          | Samsung native player                                                     | Already inert (`disabledAvplayEngine`); hide the `<object>` in web CSS                                                                                                                                                                                                | low  |
| `tizen.tvinputdevice.registerKey`                                                                                                        | `tizenAdapter.js:47-88`                                                                                       | Enable remote media keys                                                  | n/a; browsers deliver `event.key` Media*                                                                                                                                                                                                                              | low  |
| `tizen.application.*` (exit/launch/appcontrol)                                                                                           | `tizenAdapter`, `tizenEngineFsService`, `tizenPluginService`, `launchDeepLink`, `boot-guard`                  | Exit, start services, deep links                                          | exit → no-op; deep link → `location.search/hash`                                                                                                                                                                                                                      | low  |
| `tizen.systeminfo`, `webapis.productinfo/network/appcommon`                                                                              | `tizenCapabilities`, `deviceSessionRegistration`, `customPosterPhoneConfig`, `tizenScreenSaver`               | Version, model, LAN IP, screensaver                                       | Already browser-safe defaults; hide LAN-QR poster upload; `navigator.wakeLock`                                                                                                                                                                                        | low  |
| `webOS.service.request` / Luna (`com.webos.media`, `settingsservice`, `applicationManager`, `service.config`, companion, plugin service) | `webosLunaService` + 27 importers                                                                             | Track select, clock format, open in LG player, DTS probe, companion calls | `WebOsLunaService.isAvailable()` is already false; callers fall through to HTML5 `audioTracks`/`textTracks`, `Intl`, hide "open in LG player"                                                                                                                         | low  |
| `webOSSystem`/`PalmSystem` (close, relaunch, deviceInfo, blockScreenSaver, launchParams)                                                 | `app.js:535-674`, `webosAdapter`, `webosPlayerExtensions`, `launchDeepLink`                                   | Lifecycle, exit, wake lock, deep links                                    | Page Visibility (already wired), `navigator.wakeLock` (fallback already in `webosPlayerExtensions.js:129-160`, lift into browser adapter)                                                                                                                             | low  |
| Companion/EngineFS `127.0.0.1:2710` (torrents, `/proxy/` header injection, `/image-proxy`)                                               | `js/core/p2p/**`, `tizenPlaybackProxy`, `webosPlaybackProxy`, `imageProxy`                                    | Torrent streaming, header proxy                                           | **Torrents: "not supported in the browser"** (mimic Tizen 4 handling). Header proxy: our server `/relay/…` using the same URL shape                                                                                                                                   | high |
| Track/subtitle extraction (`/tracks/<url>`, `subtitleText`, `embeddedSubtitle*`, `bitmapSubtitle*`, ports 2710-2715)                     | `localMediaTracksRepository` (has a browser branch → same-origin `/tracks/`), `localMedia*SubtitleRepository` | Audio/sub track lists, embedded MKV subs, PGS                             | Our server implements `/tracks/<url>`; embedded-subtitle windows via ffmpeg extraction (v1: text subs only; PGS later)                                                                                                                                                | high |
| DTS/TrueHD → AC3 (`127.0.0.1:2715`, ffmpeg.wasm on TV)                                                                                   | `tizenDtsAudioTranscoder`, `webosDtsAudioTranscoder`                                                          | Make DTS audible                                                          | Server-side ffmpeg relay → AAC (browsers cannot decode DTS/AC3 at all in Chrome/Firefox)                                                                                                                                                                              | med  |
| Plugin egress (`127.0.0.1:2711`, Luna plugin service)                                                                                    | `pluginServiceClient.js`, `tizenPluginService`, `webosPluginService`, `pluginPolicy.js:93-99`                 | CORS-free fetch for plugin code                                           | New `WebProxyPluginService` transport → our `/plugin/fetch` (§6)                                                                                                                                                                                                      | high |
| CORS-exempt WebView                                                                                                                      | every add-on, subtitle, TMDB/Trakt/MDBList, range-probe `fetch`                                               | —                                                                         | Same-origin `/proxy?url=` via the `fetchWithBackendRetry` hook, plus the handful of direct `fetch` callers (`collectionSourceResolver`, `tmdbService`, `mdbListRepository`, `imdbEpisodeRatingsRepository`, `skipIntroRepository`, `rangeProbe`, `openSubtitlesHash`) | high |
| Remote key codes (10009/461 Back, 10252/415/19/413/412/417 media, 427/428 channel, 457 Info)                                             | `sharedKeys.js`, `playerScreenMethods-33`, `streamInfoOverlay.js`                                             | Remote navigation                                                         | Escape/Backspace already Back; add Space→play/pause, F fullscreen, M mute, I info, PageUp/Down chapters, Home/End, digits                                                                                                                                             | low  |
| Fixed 1920×1080 layout                                                                                                                   | `tizenAdapter` viewport, CSS tokens, 12 files with `1920` fallbacks                                           | TV canvas                                                                 | Responsive CSS layer for the web build (§4.3); JS fallbacks are harmless                                                                                                                                                                                              | med  |
| `boot-guard.js` "TV not supported" gate                                                                                                  | `boot-guard.js`                                                                                               | Chromium-version gate                                                     | Already skipped for `browser`; nothing to do                                                                                                                                                                                                                          | low  |
| Supabase cloud (QR login, sync RPCs), GitHub update check, nuvio.tv links                                                                | `authManager`, `*SyncService`, `app.js:182-209`, `config.js`                                                  | Account, sync, updates                                                    | Our backend implements the `.well-known/nuvio` custom-server contract; disable the GitHub update check and nuvio.tv links in the web env                                                                                                                              | low  |

---

## 3. Target architecture

```
                    Cloudflare Tunnel (TLS, DNS: watch.nmkucher.com)
                                   │
            ┌──────────────────────▼──────────────────────┐
            │  nuvio-web server (Node 22 + TypeScript,     │
            │  Fastify, one Docker container)              │
            │                                              │
            │  /login, /logout        shared-password auth │
            │  /  (static dist-web)   built web app        │
            │  /.well-known/nuvio     custom-server discov.│
            │  /auth/v1/token         JWT for web + TVs    │
            │  /rest/v1/rpc/*         watch-progress sync, │
            │                         addon list, stubs    │
            │  /addon/*               Stremio add-on for   │
            │                         home videos          │
            │  /media/*               originals, converted │
            │                         MP4s, posters (Range)│
            │  /proxy?url=            same-origin add-on   │
            │                         fetch proxy (CORS)   │
            │  /relay/<opts>/<path>   stream relay: pass-  │
            │                         through or ffmpeg    │
            │                         remux/transcode→HLS  │
            │  /tracks/<url>          track listing        │
            │  /plugin/fetch,/cancel  plugin HTTP egress   │
            │  /upload/*              resumable chunked    │
            │  /api/library/*         albums, edit, delete │
            │                                              │
            │  SQLite (metadata) · ffmpeg (jobs) ·         │
            │  /data/videos (originals + converted)        │
            └──────────────────────────────────────────────┘
```

**Browser side** = upstream app built with a `web` target (§4) plus:

- `browserAdapter` gains pointer/touch/fullscreen/wake-lock; name stays `"browser"` internally
  (so the 8 existing `isBrowser()` paths keep working); the build target is called `web`.
- Session: the server gates _everything_ (including `index.html`) behind the cookie. After login the
  app calls `GET /api/session` (cookie) which returns a short-lived JWT pair; the web adapter seeds
  the app's session store and points `ServerConfigurationStore` at our origin. From then on **all
  upstream sync services work unchanged** against our Supabase-compatible RPC subset, and the same
  endpoints serve a TV that signs in with the family email + password.
- Home-video add-on pinned as non-removable (`BUILT_IN_ADDON_URLS`, §5).
- All cross-origin `fetch` routed through `/proxy`; streams needing headers or transcoding routed
  through `/relay`.

**Repo layout** (fork of upstream; additions in new folders, minimal edits in shared files):

```
nuvio-web/
  js/, css/, scripts/, services/ …   upstream (edited only where listed in §4.1)
  web/                               web target overlay: index.html template, web.css, adapter extras
  scripts/package-web.mjs            builds dist-web/ from dist/   (npm run build:web)
  server/                            Fastify + TS backend (own package.json, tsconfig, Dockerfile)
  deploy/                            docker-compose.yml, cloudflared config, Proxmox guide, backup.sh
  PLAN.md, README-web.md, .env.example
```

---

## 4. Phase 1 — `web` platform target (client)

### 4.1 Shared upstream files that need small edits (merge-conflict surface)

Everything else is new files. Keep this list short on purpose.

| File                                                                                             | Change                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `js/platform/adapters/browserAdapter.js`                                                         | Add capabilities `hasPointer/hasTouch`, `exitApp` → no-op (Home Back opens sidebar only), `prepareVideoElement` → `playsinline` + wake lock, add `web` body class                                          |
| `js/platform/index.js`                                                                           | `isWeb()` alias; accept `__NUVIO_PLATFORM__="browser"` from the web `index.html`                                                                                                                           |
| `js/platform/sharedKeys.js`                                                                      | Map Space→10252 (play/pause), PageUp/Down→427/428, I→457 when target is not editable; new named actions `fullscreen` (F) and `mute` (M)                                                                    |
| `js/ui/navigation/focusEngine.js`                                                                | Replace the 4 `Platform.isWebOS()` pointer gates with `Platform.getCapabilities().hasPointer`; add `pointerdown`/`touchend` tap path (tap = focus + activate, no hover) and swipe→synthetic Arrow on rails |
| `js/ui/navigation/routerMethods-02-*.js`                                                         | Optional: write `location.hash` with the route so reload/deep-link works (behind `isWeb()`)                                                                                                                |
| `js/core/network/httpClient.js`                                                                  | `fetchWithBackendRetry`: when `isWeb()` and URL is cross-origin → `/proxy?url=` (mirrors `fetchViaWebOsSupabaseProxy`)                                                                                     |
| `js/core/player/playerControllerMethods-18-play.js`                                              | Browser `playbackProxy` = our `/relay` builder (same URL shape as `webosPlaybackProxy.js:55-77`); fix the DASH `canUseDashJs()`-before-load race (`:145-152`)                                              |
| `js/ui/screens/player/playerScreenMethods-35-play-stream-candidate.js`                           | Browser branch at `:243-296`: `infoHash`/`ytId`/`externalUrl`-only → "This stream type isn't supported in the browser"                                                                                     |
| `js/ui/screens/stream/streamScreenHelpers-02-flatten-streams.js`                                 | Show torrent-only rows disabled with that label instead of silently dropping (or drop, like Tizen 4 — your call, §9)                                                                                       |
| `js/ui/screens/player/playerScreenMethods-55-*.js`                                               | Use the DOM subtitle overlay on web too (drop the TV gate at `:37`) for consistent styling across Chrome/Safari/Firefox                                                                                    |
| `js/ui/screens/player/playerScreenMethods-71-on-key-down.js`                                     | Handle F (fullscreen via `#player.requestFullscreen()`), M (mute), double-click fullscreen, mouse-move control reveal/auto-hide                                                                            |
| `js/ui/screens/player/playerScreenHelpers-04-*.js`                                               | `getAudioTrackSupportState`: add a `MediaSource.isTypeSupported`/`canPlayType` gate so AC3/DTS/HEVC tracks route to the relay instead of silently failing                                                  |
| `js/data/repository/addonRepository.js`                                                          | `BUILT_IN_ADDON_URLS` (pinned, non-removable, survives sync)                                                                                                                                               |
| `js/app.js`                                                                                      | Skip the GitHub update check and the QR gate on web; call `/api/session` seeding                                                                                                                           |
| Settings P2P section (`settingsScreenPlaybackMarkup-06/-05`, `settingsScreenPlaybackActions-02`) | Reuse the Tizen-4 "unsupported" state with browser wording                                                                                                                                                 |
| `res/values/strings.xml`                                                                         | New strings (`player_error_browser_stream_unsupported`, `settings_p2p_unsupported_browser_subtitle`, logout, upload screen)                                                                                |
| `package.json`                                                                                   | `"build:web"` script                                                                                                                                                                                       |

### 4.2 New files

- `scripts/package-web.mjs`: `dist/` → `dist-web/`; writes a web `index.html` (device-width
  viewport, `__NUVIO_PLATFORM__="browser"`, PWA manifest link, service-worker registration, no
  `webOSTV.js`, no `appinfo.json`/`services/`), prunes **both** TV CSS class sets, appends
  `web/web.css` to `css/bundle.css`, writes `manifest.webmanifest` + `sw.js`.
  `npm run build` and the TV packagers stay byte-identical.
- `web/web.css`: `@media (pointer:fine)` hover styles + `cursor:pointer`; responsive overrides of
  the px tokens (`--home-poster-width`, sidebar widths, `.seeall-card`, detail hero min-heights,
  player control sizes) at `≤1100px` (tablet) and `≤700px` (phone: 2–3 columns, bottom-safe
  player controls with `env(safe-area-inset-bottom)`, bigger tap targets, `touch-action`).
  Lives outside `css/` so the TV CSS bundle never picks it up.
- `web/sw.js`: app-shell cache only (`index.html`, bundles, CSS, i18n, fonts). **Never caches
  `/media`, `/relay`, `/proxy`, `/addon`, `/rest`.**
- `js/platform/web/webPluginService.js`: plugin fetch transport (§6).
- `js/platform/web/webSession.js`: session seeding + logout.
- Upload/library admin screen (Phase 3) as new screen files under `js/ui/screens/upload/`.

### 4.3 Responsive approach

The web build uses the NuvioMobile layout on every screen size (decision 12): `web/web.css`
is appended after the TV stylesheet and is mobile-first. `html.web-mobile` (always set) carries
the phone tokens and per-screen rules (floating tab bar, stacked settings, hero-band title page,
single-column sources, natively scrolling screens); `html.web-wide` (> 700 px) and
`html.web-desktop` (> 1100 px) scale the same layout up (larger cards and text, centred reading
columns). `html.web-phone` marks a real phone and only drives the touch player chrome,
fullscreen-on-play and the landscape tweaks. Arrow-key navigation keeps working everywhere
because the focus engine is geometry-based.

### 4.4 Acceptance for Phase 1

Local `npm run build:web` + dev server; screenshots of Home, Detail, Player at 1366×768 and 390×844;
mouse hover/click/scroll, keyboard (arrows, Enter, Esc, Space, F, M), touch tap/swipe; Escape and
browser Back; a plain MP4 and an HLS stream play with subtitles; torrent stream shows the
"not supported" message; PWA installable.

---

## 5. Phase 2 — Backend (Node 22 + TypeScript, Fastify, one container)

### 5.1 Auth

- `POST /login` (rate-limited: 5/min/IP, exponential lockout) checks the password against
  `NUVIO_PASSWORD_HASH` (argon2id) and sets `nuvio_session` cookie: `httpOnly; Secure;
SameSite=Lax; Path=/`, signed with `SESSION_SECRET`, 30-day expiry when "remember me".
- Every route except `/login`, `/healthz`, `/.well-known/nuvio` and the login page assets requires
  the cookie **or** a Bearer JWT (for TVs). Static `index.html` included — unauthenticated users
  only ever see the login page.
- `POST /logout` clears the cookie; a Logout row is added to Settings → Account on web.
- `GET /api/session` (cookie) → `{access_token, refresh_token, backend_url, publishable_key}`
  so the upstream `AuthManager` becomes AUTHENTICATED against our origin.
- `/.well-known/nuvio` → `{version:1, service:"nuvio", self_hosted:true, backend_url, publishable_key,
capabilities:{email_password_auth:true, tv_login:false, watch_party:false}}` and
  `POST /auth/v1/token?grant_type=password` accepts `email=family` (any) + the shared password →
  JWT pair. **This is what lets a stock Samsung/LG Nuvio app connect later**
  (Account → Connect to custom server → email/password).

### 5.2 Watch progress / sync (Supabase-compatible subset)

Implement `POST /rest/v1/rpc/sync_pull_watch_progress`, `sync_push_watch_progress`,
`sync_delete_watch_progress` with the exact payloads upstream sends (`p_profile_id`,
`p_origin_client_id`, `p_entries[{content_id, content_type, video_id, season, episode, position,
duration, last_watched, progress_key}]`), plus `sync_pull/push_watched_items`,
`register_current_device`, and `tv_addons` (so TVs receive the home-video add-on URL
automatically). All other RPCs return `[]`/`{}` (upstream tolerates that and keeps local data).
Storage: SQLite (`better-sqlite3`).

**Resume semantics (please confirm, §9):** progress is keyed by Nuvio _profile_ (1–6, "who is
watching"), synced across all devices, with the device id recorded. That matches the Phase 5 test
"seek and resume across two devices". If you truly want _per-device_ resume with no sharing, I
key by `(profile_id, origin_client_id)` instead — a one-line change.

### 5.3 Home-video add-on (`/addon/*`, Stremio v3)

```
GET /addon/manifest.json
{ "id":"tv.nuvio.homevideos", "version":"1.0.0", "name":"Home Videos",
  "types":["movie","series"], "idPrefixes":["hv:"],
  "resources":["catalog", {"name":"meta","types":["movie","series"],"idPrefixes":["hv:"]},
               {"name":"stream","types":["movie","series"],"idPrefixes":["hv:"]}],
  "catalogs":[ {"type":"movie","id":"hv-all","name":"Home Videos","pageSize":50,
                 "extra":[{"name":"skip"},{"name":"search"}]},
               {"type":"movie","id":"hv-album-<albumId>","name":"<Album title>","pageSize":50,
                 "extra":[{"name":"skip"}]}  /* one per collection */ ] }

GET /addon/catalog/movie/hv-album-<id>.json      → {metas:[{id:"hv:<videoId>", type:"movie", name,
                                                   poster, background, description, releaseInfo, runtime}]}
GET /addon/meta/movie/hv:<videoId>.json          → {meta:{...same, released, genres:[album]}}
GET /addon/stream/movie/hv:<videoId>.json        → {streams:[
    {name:"Home Videos", title:"Converted · 1080p", url:"https://<origin>/media/<id>/play.mp4",
     behaviorHints:{filename:"<id>.mp4", videoSize:N, bingeGroup:"hv-<albumId>"}},
    {name:"Original", title:"Original · HEVC .mov", url:".../original", behaviorHints:{...}} ]}
```

Collections = one catalog each → one Home row each, reorderable/hideable with the standard tools.
Same-origin `.mp4` URLs with `Accept-Ranges` so the native engine and range probes work and
canvas artwork is never tainted. Pinned via `BUILT_IN_ADDON_URLS` on web and via `tv_addons`
sync for TVs.

### 5.4 Add-on proxy and stream relay

- `GET /proxy?url=<https url>`: session required; `http(s)` only; DNS-resolved target must not be
  loopback/RFC1918/link-local/CGNAT/metadata; ports 80/443 only; forwards method/body/headers
  minus cookies (API tokens the app attaches for Trakt/SIMKL/MDBList/Debrid are passed on); 10
  MiB body cap, 30 s timeout, 600 req/min per session; returns upstream headers (lowercased) so
  plugins and add-ons behave as on TV. Also used for cross-origin images that the hero/poster
  workers draw to canvas. The web fetch wrapper (`js/platform/web/webFetchCredentials.js`)
  retries any cross-origin request the browser refused (CORS) through it, so integrations that
  call third-party APIs directly keep working; it also sends the page to `/login` on a same-origin
  401 (expired family-password session).
- `GET /relay/<opts>/<path>`: same URL grammar as the TV companion
  (`d=<origin>&h=Name:<value>&nuvioTrace=<id>`), so upstream's `routeAdaptiveProxyRequest` and
  redirect tracing work unchanged. Every remote progressive stream is probed (`ffprobe`, with
  the browser's decode capabilities in `nuvioCaps=`), because the extension says nothing about
  the audio inside; manifests (`.m3u8`/`.mpd`) and the library's own MP4s are not. Decision:
  - MP4/WebM with codecs this browser decodes and a single audio track → direct (pass-through
    with Range and header injection only when headers are needed);
  - everything else → an on-demand HLS session (`/relay/hls/<id>/index.m3u8`,
    `server/src/lib/relaySessions.ts`): video copied when the browser decodes it (H.264 8-bit,
    HEVC when `nuvioCaps` says so, never Dolby Vision profile 5) else encoded to H.264 ≤1080p
    with HDR tone-mapping, hardware acceleration if the LXC exposes a GPU; **every** audio track
    becomes an AAC rendition (AAC copied) so the player's audio menu switches between them; text
    subtitle tracks (SRT/ASS/tx3g) become WebVTT renditions. The server reads the container's keyframe index
    (`lib/relayKeyframes.ts`: MKV Cues, MP4 stss, a few range requests) and plans segment
    boundaries on keyframes (uniform when the video is encoded), writes the VOD playlists from
    that plan and runs ffmpeg's `segment` muxer with those exact split times from the requested
    segment, `-copyts` + `mpegts_copyts` keeping absolute timestamps; a seek outside the produced
    window restarts ffmpeg there, so seeking works anywhere without transcoding the whole file. Concurrent-process cap (2), max duration
    (4 h), segments pruned behind the playhead, sessions dropped 5 min after the player's last
    request (the player pings the master playlist every 30 s while open).
- `GET /tracks/<url>` → audio/subtitle track listing (ffprobe), matching the upstream
  `localMediaTracksRepository` browser branch; `GET /subtitles.vtt?from=<url>` → fetch + SRT/ASS→VTT.

### 5.5 Static app

`dist-web/` served with long-cache hashed assets and `no-store` for `index.html`; CSP
`default-src 'self'; media-src 'self' blob:; img-src 'self' data: https:; worker-src 'self';
frame-src https://www.youtube.com; connect-src 'self'` (fonts self-hosted instead of Google).

---

## 6. Plugins: exactly how they execute, and the web sandbox

**What a plugin is.** A JavaScript scraper file (CommonJS-ish; exports
`getStreams(tmdbId, mediaType, season, episode)` returning an array of `{url, title, headers,
quality, subtitles…}`) listed in a repository `manifest.json` (`{name, version, scrapers:[{id, name,
version, filename, supportedTypes, …}]}`, parsed in `pluginModelsHelpers-02:92-175`). Only
`NUVIO_JS` repositories execute; CloudStream `.cs3` repos are metadata only. Code is fetched over
HTTPS with **no signature or integrity check** and cached per profile in IndexedDB
(`js/data/local/pluginCodeStore.js`). Add-ons, by contrast, are plain HTTP endpoints and run no code.

**Execution path today (Tizen and webOS).**
`streamRepository` → `PluginManager.executeScrapersStreaming` (pool, single-flight, 60 ms stagger)
→ `PluginRuntime.executePlugin` → **Web Worker** `assets/runtime/plugin-worker.js` (built from
`js/core/player/pluginWorker.js`) hosting **QuickJS compiled to WebAssembly** (`quickjs-emscripten`
0.32; `pluginWorker.js:644-667`) → the worker evaluates a polyfill (bridged `fetch`,
`AbortController`, `atob/btoa`, `URL`, `console`, `SCRAPER_ID`, `SCRAPER_SETTINGS`, `TMDB_API_KEY`,
`cheerio.load`, `require("cheerio"|"crypto-js")`, `eval` kept on purpose) + CryptoJS + the plugin
source inside the QuickJS context, then calls `getStreams`. Guest `fetch` → `__native_fetch` bridge
→ `postMessage` to the main thread → `PluginServiceClient.fetch` → Tizen `http://127.0.0.1:2711/fetch`
or webOS Luna `space.nuvio.webos.plugin.service` → `services/plugin-http.cjs` (dependency-free Node
HTTP client) performs the real request → response posted back and resolved into the QuickJS
promise. Bridges are deleted from the guest global after bootstrap; QuickJS enforces a memory limit
(32/64 MiB), a deadline interrupt, result caps (150), Cheerio document/element caps; the outer
worker is killed on timeout (`pluginRuntime.js:322-330`). Quotas: `PLUGIN_QUOTAS` in
`js/core/player/pluginPolicy.js:4-42`; RAM budget via `pluginResourceGovernor.js`.
`pluginPolicy.js:93-99` currently reports the browser as **unsupported** unless
`__NUVIO_ALLOW_BROWSER_PLUGIN_RUNTIME__` is set (which then uses page `fetch`, CORS-limited and
header-less).

**Trust model today (honest).** Code isolation is strong (QuickJS context in a Worker: no DOM,
cookies, localStorage, IndexedDB, Supabase token). The weak spots: plugins receive the app's
`TMDB_API_KEY` and their own `SCRAPER_SETTINGS` (may hold provider credentials) and can exfiltrate
them; they can make **arbitrary-header HTTP requests to any host including loopback** through the
local service (no SSRF guard; `Cookie`/`Authorization`/`Host` pass through); no code integrity.
`services/plugin-ca.pem` is just the Mozilla root bundle for Tizen 5.5's ancient Node, not a
MITM CA.

**Web sandbox (proposal — no plugin code on the server).**

1. Keep the upstream Worker + QuickJS runtime unchanged (it already runs in modern browsers; the
   MVP-WASM fallback is skipped). The worker is loaded from `/assets/runtime/plugin-worker.js`;
   it never sees the session cookie (fetch bridging happens on the main thread) and the guest has
   no DOM/storage. Optional belt-and-braces: host the worker from an opaque-origin sandboxed
   iframe — not needed for the stated threat model, can add later.
2. New `js/platform/web/webPluginService.js` implementing the `PluginServiceClient` contract
   (`health` fields from `pluginServiceClient.js:77-94`, `fetch`, `cancel`, `clearCache`,
   `diagnostics`): POSTs the already-validated payload to `/plugin/fetch` with the session cookie
   and returns the node-service response shape with real lowercase headers.
3. Server `/plugin/fetch`: reuse the upstream `services/plugin-http.cjs` limits (1 MiB default /
   5 MiB max response, 20 redirects with `Authorization` stripped cross-origin, 60 req/min per
   scraper, per-host circuit breaker) **plus** the hardening the TV lacks: SSRF guard on the
   resolved IP, ports 80/443 only, `Host` derived from the URL, never attach our own cookies,
   per-session bandwidth cap, redacted logs.
4. `pluginPolicy.js`: add a "browser with proxy" candidate branch using `modern` quotas (`limited`
   when `navigator.deviceMemory < 2`). `pluginResourceGovernor` works as-is.
5. Not doing without your explicit OK: any server-side JS runtime (QuickJS/`vm`) for plugins.

---

## 7. Phases 3–5 (summary; details when we get there)

- **Phase 3 uploads/library:** tus-style resumable chunked upload (≤50 MB chunks; Cloudflare free
  caps bodies at 100 MB) with a queue UI styled like the app; ffmpeg job queue (H.264/AAC MP4
  `+faststart`, thumbnail at 10 %, duration/creation date from metadata incl. iPhone `.mov`
  `com.apple.quicktime.creationdate`); "processing" badge until ready; collections CRUD with cover;
  edit title/description/date; delete with confirmation; Download = original with
  `Content-Disposition`; storage root from `VIDEO_STORAGE_PATH` (default `/data/videos`), DB at
  `/data/db/nuvio.sqlite` so moving disks = moving `/data`.
- **Phase 4 deploy:** `deploy/docker-compose.yml` (app + cloudflared), Debian LXC guide
  (mount ~500 GB volume at `/data`, Docker, `.env`, tunnel + DNS route), check of Cloudflare's
  current terms for video over Tunnel with the Caddy + port-forward and Tailscale alternatives
  written up, nightly `backup.sh` (DB + originals → second disk, rsync), and the upstream update
  recipe (`git remote add upstream …; git fetch upstream; git merge upstream/main` — conflicts
  limited to the §4.1 list).
- **Phase 5 verify:** the checklist from the brief, with `curl` proofs for unauthenticated 401s on
  `/media`, `/proxy`, `/relay`, `/addon`, `/rest`, and `README-web.md`.

---

## 8. Risks (realistic)

| #   | Risk                                                                                                                                                                                                                                           | Likelihood | Mitigation                                                                                                                                                              |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **CORS/proxy scope creep**: every cross-origin `fetch` in the app has to go through `/proxy`; I found ~8 direct `fetch` callers outside `httpClient` and two canvas workers that need CORS headers. Missing one = a broken feature only on web | high       | One rewrite hook + a grep-based lint in `package-web.mjs` that fails the build on raw `fetch(` outside an allowlist                                                     |
| 2   | **Transcoding CPU on a home box**: HEVC iPhone clips and MKV/AC3 third-party streams transcode in software if the LXC has no GPU; 2 concurrent 1080p jobs ≈ one modern core each                                                               | med        | Pre-convert uploads in the background (Phase 3) so home videos never transcode live; cap live relay jobs at 2; prefer remux (`-c copy`) whenever the browser can decode |
| 3   | **Cloudflare free plan + video**: 100 MB request cap (handled by chunking); their terms on serving video through the proxy have been relaxed but non-HTML-heavy traffic can still be throttled                                                 | med        | Phase 4 checks the current terms; fallback designs ready (Caddy + port forward, or Tailscale)                                                                           |
| 4   | **Open-proxy abuse** of `/proxy`, `/relay`, `/plugin/fetch`                                                                                                                                                                                    | med        | Session required, SSRF guard on resolved IPs, ports 80/443, size/time/rate caps, no cookie forwarding                                                                   |
| 5   | **localStorage 5 MB quota** on a long-lived family install (progress capped at 5000 entries upstream)                                                                                                                                          | low        | Server is the source of truth for progress; upstream caps/compaction kept                                                                                               |
| 6   | **Phone layout** is an override on a TV-first CSS base (~6,100 px literals); some screens (Settings two-pane, Stream 40/60 grid) will need per-screen work                                                                                     | med        | Prioritise Home, Detail, Stream, Player, Upload on phone; keep others usable-but-TV-shaped in v1                                                                        |
| 7   | **Upstream churn**: 290 commits in the shallow window, very active                                                                                                                                                                             | med        | Edits confined to §4.1; all new code in new files/dirs; merge recipe in Phase 4                                                                                         |
| 8   | **Plugins with custom headers** need `/relay` for playback; plugins get `TMDB_API_KEY`                                                                                                                                                         | low        | Relay in scope; TMDB key optional for a home-video site (see §9)                                                                                                        |
| 9   | **Safari/iOS quirks**: no MKV, `playsinline`, autoplay policy, PWA service-worker limits, `env(safe-area-inset)`                                                                                                                               | med        | iOS Safari is in the Phase 5 matrix; HLS relay covers MKV on Safari                                                                                                     |
| 10  | **Embedded subtitles/PGS** from third-party MKV streams need server extraction                                                                                                                                                                 | low        | v1: external SRT/VTT/ASS + HLS/DASH text; embedded text subs via relay extraction; PGS later                                                                            |

---

## 9. Decisions I need from you before Phase 1

1. **Resume semantics** (§5.2): synced across devices per Nuvio profile (recommended), or strictly
   per device?
2. **Default add-ons on web**: keep upstream defaults (Cinemeta + OpenSubtitles → Home shows
   "Popular movies" rows) alongside Home Videos, or ship Home Videos only and let you add others?
3. **Torrent-only rows**: hide them (Tizen 4 behaviour) or show them greyed out with "Not supported
   in the browser"?
4. **TMDB**: provide a TMDB API key in `.env` (artwork/ratings for third-party sources; also handed
   to plugin code) or leave it off?
5. **Plugin egress policy**: block private/loopback targets and non-80/443 ports (recommended);
   allow plugin-supplied `Cookie`/`Authorization` headers to third parties (upstream does)?
6. **Dependencies** to add (ask-before-adding rule): `fastify`, `@fastify/cookie`,
   `@fastify/static`, `@fastify/rate-limit`, `argon2`, `jose` (JWT), `better-sqlite3`,
   `undici` (proxy), `@tus/server` (resumable uploads; or a small custom chunk protocol),
   `fluent-ffmpeg`-free direct `ffmpeg`/`ffprobe` spawning, `typescript`, `vitest`, `zod`.
   Container base: `node:22-bookworm-slim` + `ffmpeg` from Debian. Client side: no new
   dependencies.
7. **Branching**: work on a `web` branch in the fork with `main` tracking upstream (recommended),
   or everything on `main`?

Nothing in Phase 1 depends on 1, 4 or 5; I will start it on your OK and use the recommended
defaults for 2, 3, 6 and 7 unless you say otherwise.

Decided 2026-11-28: recommended defaults for all seven.

8. **Exposure** (Phase 4): keep Cloudflare Tunnel (`COMPOSE_PROFILES=tunnel`) despite the
   video clause in Cloudflare's terms; Caddy and Tailscale stay documented in
   `deploy/README.md` as the fallback if Cloudflare ever sends a notice. Decided 2026-11-29.
9. **Sync backend** (after deployment): the user wants the real Nuvio experience, so the web
   build signs in to the Nuvio cloud account with the stock TV-login flow (`NUVIO_WEB_SYNC=cloud`,
   official backend settings imported from the release package by
   `deploy/import-official-env.sh`). The Phase 2 account-less sync stays available as
   `NUVIO_WEB_SYNC=local`. Decided 2026-11-29.
10. **Playback parity** (after the first real streams): add-on streams are mostly MKV/MP4 with
    AC3/EAC3/DTS audio, which played silently or not at all. The relay now probes every stream
    and serves an on-demand, seekable HLS session with per-track audio and subtitle renditions
    (§5.4); the remux-to-MP4 mode is gone. Decided 2026-11-29.
11. **Browser chrome and phone layout** (user request after the first update): a round Back
    button on pushed screens and in the player, a Full screen button next to the time, and on
    phones a bottom tab bar in place of the TV sidebar with mobile-sized Home/Detail/Streams/
    Settings/Search/Library/player styles, following the NuvioMobile app's structure
    (`js/platform/web/webChrome.js`, `web/web.css`). Decided 2026-11-29.
12. **Mobile layout everywhere** (user request after the phone rebuild): the TV layout's spacing
    never fit a browser window, so every page (Home, title, sources, search, library, settings,
    profiles, sign-in, add-ons, Home Videos) now uses the mobile layout on desktop too, scaled
    up with `html.web-wide` / `html.web-desktop`; the TV-look desktop override layer is gone.
    The player keeps its desktop control bar on computers. Decided 2026-12-02.
