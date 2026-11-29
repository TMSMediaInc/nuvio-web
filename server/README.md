# Nuvio Web server

Node 22 + TypeScript + Fastify. One process serves the built web app, the
shared-password login, the home-video add-on and media files, the add-on
proxy and stream relay, the plugin HTTP egress, and a Supabase-compatible
sync subset that stock Nuvio TV apps can also talk to.

## Run locally

```bash
cd server
npm install
npm run hash-password -- "the family password"   # → NUVIO_PASSWORD_HASH
cp .env.example .env                                # fill in the hash, SESSION_SECRET, paths
npm run dev                                         # http://localhost:8080 (tsx watch)
```

The server serves `../dist-web` (build it with `npm run build:web` in the repo
root) and generates `/web.env.js` with its own endpoints, so the app's proxy,
relay, plugin egress, session seeding and pinned Home Videos add-on are on.

## Add videos (until the Phase 3 upload screen)

```bash
npm run import -- --collection "Summer 2024" --title "Beach day" /path/to/IMG_0001.MOV
```

Copies the original under `VIDEO_STORAGE_PATH/originals`, probes it, writes a
thumbnail, and converts to H.264/AAC MP4 (`web/`) unless the original already
plays in browsers. Collections become Home rows.

## Routes

| Route                                                                     | Auth           | Purpose                                                                                               |
| ------------------------------------------------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------- |
| `GET /login`, `POST /login`, `POST /logout`                               | public         | Family password → `nuvio_session` cookie (httpOnly, SameSite=Lax, Secure on https), 5 attempts/min/IP |
| `GET /healthz`                                                            | public         | Liveness                                                                                              |
| `GET /.well-known/nuvio`                                                  | public         | Custom-server discovery for Nuvio clients                                                             |
| `POST /auth/v1/token?grant_type=password\|refresh_token`                  | public, 10/min | Supabase-shaped token grants (TVs sign in with the family password)                                   |
| `GET /api/session`                                                        | cookie         | Token pair + backend config for the web app                                                           |
| `POST /api/logout-all`                                                    | session        | Invalidates every cookie and token                                                                    |
| `GET /` and static                                                        | cookie         | The web app (`dist-web`)                                                                              |
| `GET /addon/*`                                                            | session        | Stremio add-on: manifest, catalogs (one per collection + all/search), meta, streams                   |
| `GET /media/:id/play.mp4`, `/original[?download]`, `/poster`, `/backdrop` | session        | Library files with Range support                                                                      |
| `GET /proxy?url=`                                                         | session        | Same-origin CORS proxy for add-on/metadata requests                                                   |
| `GET /relay/probe/…`, `/relay/…`, `/relay/hls/…`                          | session        | Stream relay: pass-through with header injection, MKV remux, HLS transcode                            |
| `POST /plugin/fetch`, `/plugin/cancel`, `GET /plugin/health`              | session        | HTTP egress for Nuvio JS plugins (which run in the browser Worker)                                    |
| `GET /tracks/:url`, `GET /subtitles.vtt?from=`                            | session        | Track listing (ffprobe) and SRT→VTT subtitle fetch                                                    |
| `POST /rest/v1/rpc/:fn`, `/rest/v1/addons`, `/rest/v1/plugins`            | session        | Sync: watch progress, watched items, devices, add-on/plugin lists, overview                           |

Every outbound request (proxy, relay, plugin, tracks) is validated by
`src/lib/egress.ts`: http(s) only, ports 80/443, DNS-resolved targets must not
be private/loopback/link-local/CGNAT, connections are pinned to the validated
address, redirects re-validated per hop. `ALLOW_PRIVATE_TARGETS=true` relaxes
that for local development only.

## Sessions and tokens

One shared password; `argon2id` hash in `NUVIO_PASSWORD_HASH`. Sessions are
HS256 JWTs signed with `SESSION_SECRET` (cookie: 30 days with "remember me",
else 1 day; bearer access tokens 1 h + refresh tokens 30 days). Every token
carries the `auth_generation` stored in the DB; `POST /api/logout-all` bumps it
to sign out every device at once (do this after changing the password).

## Data

SQLite at `DATA_PATH/db/nuvio.sqlite` (WAL). Tables: `videos`, `collections`,
`collection_videos`, `watch_progress`, `watched_items`, `devices`, `addons`,
`plugins`, `settings`. Media under `VIDEO_STORAGE_PATH/{originals,web,thumbs}`.
Moving to a bigger disk = moving `/data`.

## Tests

```bash
npm test          # vitest: auth gate, sync contract, egress, proxy, relay, plugin egress
npm run typecheck
```
