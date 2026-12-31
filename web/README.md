# Nuvio Web

Nuvio Desktop in a browser, behind one shared password. The desktop app's own Kotlin code is compiled to WebAssembly; a small Node server keeps the password and the shared Nuvio session, fetches what browsers may not, and converts video that browsers cannot play.

- `web/`: the browser build. It reads `composeApp/src` as it is, so nothing upstream is edited. `src/wasmJsMain` holds the browser's version of the platform code, and `reuse.txt` lists the desktop files used unchanged.
- `web/vendor/`: bundled JavaScript libraries (video, plugin engine, cryptography).
- `server/`: password, network access, stream conversion.
- `web/deploy/`: container, installer and checks.

## Run it here

Needs JDK 17, Node 22 and ffmpeg.

```bash
(cd web/vendor && npm ci && npm run build)
(cd web && ./gradlew wasmJsBrowserDevelopmentExecutableDistribution)
(cd server && npm ci && cp -n .env.example .env && npm run dev)   # fill in .env first
```

## Put it on the server

A push to the `desktop` branch builds the container on GitHub and attaches it to the `web-latest` release. Then, as root in the server's Docker container:

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/TMSMediaInc/nuvio-web/desktop/web/deploy/install.sh)
```

The first run takes over the password and settings of the old site in `/opt/nuvio-web` and stops it; its files stay. Later:

```bash
/opt/nuvio/install.sh              # update
/opt/nuvio/install.sh --rollback   # back to the previous build
/opt/nuvio/install.sh --old-site   # back to the old site
```

`web/deploy/verify.sh https://watch.nmkucher.com` checks that nothing opens without the password.

## Follow a new Nuvio Desktop version

```bash
git fetch upstream && git merge upstream/Dev
(cd web && ./gradlew wasmJsBrowserDistribution)
```

A compile error then names any platform function that needs a browser version.

## Not included

Torrents, Usenet, external players, Discord status and the tray icon. Subtitle sync by listening to the audio is also missing; sync from the subtitles inside the film works.

Licensed under GPL-3.0, like Nuvio Desktop.
