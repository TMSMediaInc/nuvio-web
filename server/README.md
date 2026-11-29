# Nuvio Web server

Node 22 + TypeScript + Fastify. One process serves the built web app, the
shared-password login, the home-video add-on and media files, the add-on
proxy and stream relay, the plugin HTTP egress, and a Supabase-compatible
sync subset that stock Nuvio TV apps can also talk to.

Production deployment (Docker, Proxmox, Cloudflare Tunnel/Caddy/Tailscale, backups) is
described in [`deploy/README.md`](../deploy/README.md).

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

## Add videos

The browser upload screen talks to `/api/uploads` (resumable chunks) and
`/api/library/*`; the command line does the same work synchronously:

```bash
npm run import -- --collection "Summer 2024" --title "Beach day" /path/to/IMG_0001.MOV
```

Both put the original under `VIDEO_STORAGE_PATH/originals`, probe it (duration,
size, codecs, recording date: QuickTime `creationdate` → `creation_time` → the
browser's `lastModified` → now), write a thumbnail at 10 % (max 10 s), and
convert to H.264/AAC MP4 (`web/`) unless the original already plays in browsers.
Uploads run through the in-process job queue (`jobs` table, `CONVERT_CONCURRENCY`
workers, progress from `ffmpeg -progress`); jobs left `running` by a crash are
re-queued on start-up. Collections become Home rows.

### Upload protocol (tus-like, no library)

1. `POST /api/uploads` `{name, size, type, lastModified?, collectionId?}` →
   `201 {uploadId, chunkSize, offset: 0, expiresAt}`. Video extension or
   `video/*` type required; `size ≤ UPLOAD_MAX_BYTES`.
2. `PATCH /api/uploads/:id` with `Content-Type: application/offset+octet-stream`,
   `Upload-Offset: <n>` and a raw body of at most `chunkSize` bytes, streamed to
   disk → `204` + `Upload-Offset: <newOffset>`. `409 {error:"offset_mismatch",
offset}` when the offset is stale (resume from `offset`); `400 exceeds_size`
   when a chunk would run past `size`.
3. `GET /api/uploads/:id` → `{uploadId, name, size, offset, status:
"uploading"|"complete"|"expired"}` to resume after a reload.
4. `POST /api/uploads/:id/complete` `{title?, recordedAt?, collectionId?}` →
   `201 {video}`: the file moves into the library as a `processing` video and a
   `convert` job is queued. `DELETE /api/uploads/:id` abandons an upload.

Partial uploads live in `DATA_PATH/uploads/<id>` and are removed after 48 h.

## Routes

| Route                                                                          | Auth           | Purpose                                                                                                    |
| ------------------------------------------------------------------------------ | -------------- | ---------------------------------------------------------------------------------------------------------- |
| `GET /login`, `POST /login`, `POST /logout`                                    | public         | Family password → `nuvio_session` cookie (httpOnly, SameSite=Lax, Secure on https), 5 attempts/min/IP      |
| `GET /healthz`                                                                 | public         | Liveness                                                                                                   |
| `GET /.well-known/nuvio`                                                       | public         | Custom-server discovery for Nuvio clients                                                                  |
| `POST /auth/v1/token?grant_type=password\|refresh_token`                       | public, 10/min | Supabase-shaped token grants (TVs sign in with the family password)                                        |
| `GET /api/session`                                                             | cookie         | Token pair + backend config for the web app                                                                |
| `POST /api/logout-all`                                                         | session        | Invalidates every cookie and token                                                                         |
| `GET /` and static                                                             | cookie         | The web app (`dist-web`)                                                                                   |
| `GET /addon/*`                                                                 | session        | Stremio add-on: manifest, catalogs (one per collection + all/search), meta, streams                        |
| `GET /media/:id/play.mp4`, `/original[?download]`, `/poster`, `/backdrop`      | session        | Library files with Range support (`play.mp4` is the converted copy, or the original when it already plays) |
| `GET /media/collections/:id/cover`                                             | session        | Collection artwork: cover video's thumbnail, else newest ready video's, else the app icon                  |
| `POST /api/uploads`, `GET/PATCH/DELETE /api/uploads/:id`, `POST …/complete`    | session        | Resumable chunked uploads (see above)                                                                      |
| `GET /api/library/overview`, `GET /api/library/jobs`                           | session        | Counts per status, storage use (`statfs` free bytes), queued/running jobs; last 50 jobs                    |
| `GET /api/library/videos[?collection=id\|none\|all&status=&q=&limit=&offset=]` | session        | `{videos:[VideoDto], total}` newest recorded first                                                         |
| `GET/PATCH/DELETE /api/library/videos/:id`, `POST …/reconvert`                 | session        | VideoDto; edit title/description/recordedAt; delete files + rows (cancels a running ffmpeg); requeue       |
| `GET/POST /api/library/collections`, `PATCH/DELETE …/:id`                      | session        | CollectionDto CRUD (`coverVideoId`, `sortOrder`); deleting keeps the videos                                |
| `PUT/DELETE /api/library/collections/:id/videos/:videoId`, `PUT …/order`       | session        | Membership (`{position?}`) and collection ordering (`{ids}`)                                               |
| `GET /proxy?url=`                                                              | session        | Same-origin CORS proxy for add-on/metadata requests                                                        |
| `GET /relay/probe/…`, `/relay/…`, `/relay/hls/…`                               | session        | Stream relay: pass-through with header injection, MKV remux, HLS transcode                                 |
| `POST /plugin/fetch`, `/plugin/cancel`, `GET /plugin/health`                   | session        | HTTP egress for Nuvio JS plugins (which run in the browser Worker)                                         |
| `GET /tracks/:url`, `GET /subtitles.vtt?from=`                                 | session        | Track listing (ffprobe) and SRT→VTT subtitle fetch                                                         |
| `POST /rest/v1/rpc/:fn`, `/rest/v1/addons`, `/rest/v1/plugins`                 | session        | Sync: watch progress, watched items, devices, add-on/plugin lists, overview                                |

Every outbound request (proxy, relay, plugin, tracks) is validated by
`src/lib/egress.ts`: http(s) only, ports 80/443, DNS-resolved targets must not
be private/loopback/link-local/CGNAT, connections are pinned to the validated
address, redirects re-validated per hop. `ALLOW_PRIVATE_TARGETS=true` relaxes
that for local development only.

### Library DTOs

```ts
VideoDto = {
  id, metaId: "hv:<id>", title, description, recordedAt: ms|null, createdAt, updatedAt,
  durationMs, width, height, status: "processing"|"ready"|"failed",
  progress: 0–100 while processing else null, error,
  original: { name, size, mime, codec }, converted: { size } | null,
  thumbUrl: "/media/<id>/poster", playUrl: "/media/<id>/play.mp4" | null,
  downloadUrl: "/media/<id>/original?download=1", collections: [{ id, title }]
}
CollectionDto = { id, title, description, coverVideoId, coverUrl: "/media/collections/<id>/cover",
  videoCount, sortOrder, createdAt, updatedAt }
```

Every 4xx from these routes is `{error: "<code>", message}`; unknown ids are 404.

## Sessions and tokens

One shared password; `argon2id` hash in `NUVIO_PASSWORD_HASH`. Sessions are
HS256 JWTs signed with `SESSION_SECRET` (cookie: 30 days with "remember me",
else 1 day; bearer access tokens 1 h + refresh tokens 30 days). Every token
carries the `auth_generation` stored in the DB; `POST /api/logout-all` bumps it
to sign out every device at once (do this after changing the password).

## Data

SQLite at `DATA_PATH/db/nuvio.sqlite` (WAL). Tables: `videos`, `collections`,
`collection_videos`, `jobs`, `watch_progress`, `watched_items`, `devices`,
`addons`, `plugins`, `settings`. Media under
`VIDEO_STORAGE_PATH/{originals,web,thumbs}`, in-flight uploads under
`DATA_PATH/uploads`. Moving to a bigger disk = moving `/data`.

Env keys for this part: `UPLOAD_CHUNK_BYTES` (default 40 MiB), `UPLOAD_MAX_BYTES`
(default 20 GiB), `CONVERT_CONCURRENCY` (default 1; 0 disables the worker),
`FFMPEG_HWACCEL` (`videotoolbox` / `vaapi` / empty for libx264).

## Tests

```bash
npm test          # vitest: auth gate, sync contract, egress, proxy, relay, plugin egress,
                  #         uploads, convert jobs (needs ffmpeg; skipped otherwise), library API
npm run typecheck
```
