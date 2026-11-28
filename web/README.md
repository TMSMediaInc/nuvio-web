# Nuvio Web target

The browser / PWA build of Nuvio TV. It is the upstream `browser` platform
adapter served as an installable web app, with mouse, keyboard, touch and
responsive layouts added on top. TV builds (`package:tizen`, `package:webos`)
are untouched: everything web-specific lives in this folder, in
`js/platform/web/`, and in a short list of shared files (see `PLAN.md` §4.1).

## Build and run

```bash
npm run build:web      # npm run build + scripts/package-web.mjs → dist-web/
npm run serve:web      # static dev server on http://127.0.0.1:4174 (no backend)
```

`dist-web/` contains the app shell (`index.html`, bundles, `css/bundle.css`
with both TV class sets pruned and `web/web.css` appended), `manifest.webmanifest`,
`sw.js` (app-shell cache only, never media) and `web.env.js`.

## Runtime configuration (`web.env.js`)

`scripts/package-web.mjs` reads `web/web.env` (or `web/web.env.example`) and
environment variables of the same names and writes them to `dist-web/web.env.js`
as `window.__NUVIO_WEB__`. In production the Nuvio Web server serves that file
itself. Empty values turn a feature off.

| Key                            | Purpose                                                                               |
| ------------------------------ | ------------------------------------------------------------------------------------- |
| `NUVIO_WEB_PROXY_URL`          | Same-origin proxy prefix for cross-origin add-on/metadata fetches, e.g. `/proxy?url=` |
| `NUVIO_WEB_RELAY_URL`          | Stream relay base (header injection, remux/transcode), e.g. `/relay`                  |
| `NUVIO_WEB_PLUGIN_FETCH_URL`   | Plugin HTTP egress base, e.g. `/plugin`                                               |
| `NUVIO_WEB_SESSION_URL`        | Cookie → sync-token exchange, e.g. `/api/session`                                     |
| `NUVIO_WEB_LOGOUT_URL`         | Logout endpoint shown in Settings                                                     |
| `NUVIO_WEB_BUILTIN_ADDON_URLS` | Comma-separated add-on manifest URLs that are always installed and cannot be removed  |
| `NUVIO_WEB_UPDATE_CHECK`       | `true` to keep upstream's GitHub release check                                        |

## Local test fixtures

`web/dev-fixtures/` holds a tiny Stremio add-on (`addon/`) and sample media
(`media/`, generated, git-ignored) that `serve:web` exposes under `/dev/`.
Pin it with `NUVIO_WEB_BUILTIN_ADDON_URLS=http://localhost:4174/dev/addon/manifest.json`
in `web/web.env` to get a "Dev Samples" row with a playable MP4 and a
torrent-only entry (shown greyed out as "Not supported in the browser").
Regenerate the media with:

```bash
ffmpeg -f lavfi -i "testsrc2=size=1280x720:rate=30:duration=20" -f lavfi -i "sine=frequency=440:duration=20" -c:v libx264 -pix_fmt yuv420p -c:a aac -movflags +faststart web/dev-fixtures/media/sample.mp4
```

## Input

- Arrow keys, Enter, Escape / Backspace (Back) work as on TV.
- Mouse / trackpad: hover focuses, click activates, wheel scrolls.
- Touch: tap focuses + activates; rails scroll natively.
- Player: Space play/pause, F fullscreen, M mute, I stream info,
  PageUp/PageDown chapters, plus upstream's S/T/C/E/P/R letter keys.
  Double-click the video for fullscreen; moving the mouse reveals the controls.

## Layout

Desktop keeps the TV look (the `clamp()` tokens already scale between 1280
and 1920 px). `web/web.css` adds tablet (≤1100 px) and phone (≤700 px)
overrides for the profile picker, Home, Detail, Streams and Player, and
`js/platform/web/webLayout.js` scales the JS-computed Home card sizes.
