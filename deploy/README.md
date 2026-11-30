# Deploying Nuvio Web on Proxmox

One container runs everything (Node server + ffmpeg + the built web app). This folder holds the
compose file, an install script for a Debian container on Proxmox, the nightly backup, and the
update path. Three ways to reach the site are supported; pick one in `.env`:

| `COMPOSE_PROFILES` | How family reaches it                               | Needs                                            |
| ------------------ | --------------------------------------------------- | ------------------------------------------------ |
| `tunnel`           | `https://watch.nmkucher.com` via Cloudflare Tunnel  | Cloudflare account, nothing opened on the router |
| `caddy`            | `https://watch.nmkucher.com` straight to your house | Ports 80/443 forwarded, DNS-only record          |
| _(empty)_          | `https://nuvio.<tailnet>.ts.net` over Tailscale     | Tailscale app on every family device             |

Read [Cloudflare and video](#cloudflare-and-video) before choosing `tunnel`.

```
family browser ──HTTPS──▶ cloudflared / Caddy / tailscale serve ──▶ nuvio-web:8080
                                                                       ├── /data/db/nuvio.sqlite
                                                                       ├── /data/videos/{originals,web,thumbs}
                                                                       └── /data/uploads (in-flight chunks)
```

## 1. Create the container on Proxmox

A Debian 12 (bookworm) unprivileged LXC is enough; a VM works the same way if you prefer.

1. Download the `debian-12-standard` template (Datacenter → storage → CT Templates).
2. Create the CT: 4 cores, 4 GB RAM, 16 GB root disk, unprivileged, static IP or DHCP
   reservation. ffmpeg uses the CPU for conversions, so more cores only make uploads convert
   faster.
3. Docker needs nesting. On the Proxmox host:

   ```bash
   pct set <CTID> -features nesting=1,keyctl=1
   ```

4. Give it the big disk as a mount point (600 GB covers ~200 GB of originals plus converted
   copies and growth). On the host, with `<storage>` being your ZFS/LVM pool:

   ```bash
   pct set <CTID> -mp0 <storage>:600,mp=/data
   ```

   To use an existing folder on the host instead (e.g. a ZFS dataset you already have), use
   `-mp0 /tank/nuvio,mp=/data` and map ownership to the container's uid 1000 (see Proxmox's
   "unprivileged LXC uid mapping" docs) or make the folder world-writable.

5. Optional, Intel/AMD GPU for faster conversions and stream relays: pass `/dev/dri` into the CT
   and uncomment the `devices:` block in `docker-compose.yml`, then set `FFMPEG_HWACCEL=vaapi`.
   Without it, streams whose video must be re-encoded (HEVC on a browser without hardware
   decoding, 10-bit, old codecs) use the CPU at ≤1080p (`RELAY_MAX_HEIGHT`). H.264 video is
   never re-encoded, only its audio.

6. Start the CT and open a console (`pct enter <CTID>`).

## 2. Install

Push the `web` branch to a Git remote the server can reach (a private GitHub repo is fine;
keep the LICENSE and attribution, the code stays GPL-3.0). The Debian template has no `curl`,
so as root in the container:

```bash
apt-get update && apt-get install -y curl
```

```bash
REPO_URL=https://github.com/<you>/nuvio-web.git bash <(curl -fsSL https://raw.githubusercontent.com/<you>/nuvio-web/web/deploy/setup-lxc.sh)
```

or clone first and run `bash /opt/nuvio-web/deploy/setup-lxc.sh`.

With a **private** repo the raw URL and the clone need credentials. Either make the repo public
(the code is GPL-3.0 anyway) or give the container a read-only deploy key:

```bash
ssh-keygen -t ed25519 -N '' -f /root/.ssh/nuvio_deploy -C nuvio-ct      # on the container
cat /root/.ssh/nuvio_deploy.pub                                         # paste into GitHub → repo → Settings → Deploy keys (read-only)
printf 'Host github.com\n  IdentityFile /root/.ssh/nuvio_deploy\n' >> /root/.ssh/config
git clone -b web git@github.com:<you>/nuvio-web.git /opt/nuvio-web
bash /opt/nuvio-web/deploy/setup-lxc.sh
```

`update.sh` then pulls over the same key. The script installs Docker CE,
git and rsync, creates `/data/nuvio` owned by uid 1000, clones the repo into `/opt/nuvio-web` and
seeds `deploy/.env` with a random `SESSION_SECRET`.

## 3. Configure and start

```bash
cd /opt/nuvio-web/deploy
nano .env            # PUBLIC_URL, COMPOSE_PROFILES, TUNNEL_TOKEN or SITE_HOST, BACKUP_DEST
./import-official-env.sh   # Nuvio cloud settings (backend URL, keys) from the official release
docker compose build # first build takes a few minutes (npm install + web bundle)
docker compose run --rm --no-deps app node server/dist/cli/hash-password.js
```

Type the family password at the prompt. It prints a complete `NUVIO_PASSWORD_HASH='…'` line;
replace the empty one in `.env` with it. The single quotes are required, because the hash
contains `$` characters that docker compose would otherwise expand as variables. Then:

```bash
docker compose up -d
docker compose logs -f app
curl -s http://127.0.0.1:8080/healthz      # {"ok":true}
```

`.env` is read by both compose and the app container, so one file holds everything. It is
git-ignored; `chmod 600` it.

`import-official-env.sh` downloads the current official Tizen package from the NuvioMedia
GitHub release, reads its `nuvio.env.js` (backend URL, publishable key, TMDB/Trakt/SIMKL client
ids) and appends those values to `.env`; the server hands them to the app as `/nuvio.env.js`.
That is what makes the web build sign in to a normal Nuvio account (`NUVIO_WEB_SYNC=cloud`).
Re-run it after an upstream release if sign-in or metadata stops working, then
`docker compose up -d`.

## 4. Expose it

### Option A: Cloudflare Tunnel (`COMPOSE_PROFILES=tunnel`)

1. Cloudflare dashboard → Zero Trust → Networks → Tunnels → Create a tunnel → Cloudflared.
   Name it `nuvio`.
2. On the install page pick **Docker** and copy only the token after `--token`. Put it in
   `TUNNEL_TOKEN=` in `.env`.
3. Public hostname tab: subdomain `watch`, domain `nmkucher.com`, type **HTTP**, URL
   `app:8080` (the compose service name). Cloudflare creates the DNS record.
4. `PUBLIC_URL=https://watch.nmkucher.com`, then `docker compose up -d`.

Cloudflare's free plan caps request bodies at 100 MB; uploads are sent in 40 MB chunks so that
is fine. Nothing else needs changing in the zone. The app sets `Cache-Control` so Cloudflare does
not cache the app shell or video.

### Option B: Caddy with Let's Encrypt (`COMPOSE_PROFILES=caddy`)

1. Router: forward TCP 80 and 443 (and UDP 443 for HTTP/3, optional) to the container's IP.
2. Cloudflare DNS: an `A` record `watch` → your public IP with the proxy **off** (grey cloud,
   "DNS only"). With a dynamic home IP, run a DDNS updater on the container (`ddclient` has a
   Cloudflare provider; `apt install ddclient`).
3. `.env`: `SITE_HOST=watch.nmkucher.com`, `PUBLIC_URL=https://watch.nmkucher.com`,
   `COMPOSE_PROFILES=caddy`.
4. `docker compose up -d`; Caddy fetches the certificate on first request.

Your home IP becomes visible to anyone who looks up the name, and the login page is reachable
from the whole internet. The server rate-limits logins to 5 per minute and stores an argon2id
hash, so a brute force is impractical, but keep the password long.

### Option C: Tailscale (no profile)

No ports opened, no Cloudflare involved, but everyone in the family installs the Tailscale app
and signs in to your tailnet (the free personal plan allows 3 users; "share" a device with other
tailnets for more).

```bash
curl -fsSL https://tailscale.com/install.sh | sh
tailscale up
tailscale serve --bg 8080            # HTTPS on https://<ct-name>.<tailnet>.ts.net
```

Set `PUBLIC_URL` to that `ts.net` URL and leave `COMPOSE_PROFILES` empty. Tailscale Funnel can
publish the same URL to the open internet, but it goes through Tailscale's relays with limited
bandwidth, so it is not a good fit for video.

## Cloudflare and video

Checked on 2026-11-29 against Cloudflare's own pages:

- Cloudflare's [Delivering videos with Cloudflare](https://developers.cloudflare.com/fundamentals/reference/policies-compliances/delivering-videos-with-cloudflare/)
  page says that on Free, Pro and Business plans a site that "appears to be serving videos or a
  disproportionate amount of large files" without the paid products may have its content
  redirected or limited, with an e-mail notice first. The same page has a **Cloudflare Tunnel**
  section: public-hostname traffic on those plans "is subject to the terms described on this
  page"; only private network routes (WARP clients) are exempt.
- The [Service-Specific Terms](https://www.cloudflare.com/service-specific-terms-application-services/)
  (CDN section, last updated 2026-09-28) say Cloudflare "reserves the right to disable or
  limit your access" when the CDN is used to serve video without Stream, Images or the
  Developer Platform. The 2023 [blog post](https://blog.cloudflare.com/updated-tos/) that
  removed old section 2.8 only moved this restriction into the CDN terms; it did not lift it.

What that means for a family site: a few people watching home videos through the free tunnel is
exactly the traffic Cloudflare says it may limit. Many people run Jellyfin or Plex this way and
most never hear from Cloudflare, but it is against the terms and the first sign of trouble is an
e-mail followed by throttling, not an outage. The tunnel is the easiest option to set up, which
is why it is still in the compose file; the Caddy and Tailscale options are the ones that comply.
Switching later is a one-line change in `.env` plus the DNS record. The web app does not care
which is used.

## 5. Verify

`verify.sh` runs the whole checklist against a running instance with curl (public pages,
401 on every private route, cookie flags, open-proxy guards, the chunked upload protocol, an
upload → convert → play → download → delete round trip, logout revocation, login rate limit):

```bash
BASE_URL=https://watch.nmkucher.com NUVIO_PASSWORD='…' SAMPLE=/path/to/small.mp4 /opt/nuvio-web/deploy/verify.sh
```

It ends with "N passed, 0 failed" and exits non-zero otherwise. It deliberately trips the login
rate limit at the end, so wait a minute before signing in again. Then by hand:

- Phone and laptop: `https://watch.nmkucher.com` shows the login page, wrong password is
  refused, right password opens Nuvio. Unauthenticated API calls answer 401:

  ```bash
  curl -s -o /dev/null -w '%{http_code}\n' https://watch.nmkucher.com/api/library/overview
  ```

- Home Videos → drop a clip → progress → "Ready" → play on a phone.
- Install the PWA (Chrome: address bar install icon; iOS Safari: Share → Add to Home Screen).
- `docker compose ps` shows `nuvio-web` healthy.

## 6. Backups

`backup.sh` takes a consistent SQLite snapshot through the running container, rsyncs the
snapshot, the original files and thumbnails to `BACKUP_DEST` (mount a second disk, USB drive or
NFS/SMB share there) and prunes snapshots older than `BACKUP_KEEP_DAYS`. Converted copies are
not copied because "Convert again" rebuilds them. Deleted videos are kept on the backup disk
unless you set `BACKUP_MIRROR=1` in `.env`.

```bash
cp /opt/nuvio-web/deploy/nuvio-backup.cron /etc/cron.d/nuvio-backup   # 03:15 nightly
/opt/nuvio-web/deploy/backup.sh                                      # run one now
tail /var/log/nuvio-backup.log
```

Restore onto a fresh install (after steps 1–3, before uploading anything):

```bash
cd /opt/nuvio-web/deploy && docker compose stop app
cp /mnt/backup/nuvio/db/nuvio-<latest>.sqlite /data/nuvio/db/nuvio.sqlite
rm -f /data/nuvio/db/nuvio.sqlite-wal /data/nuvio/db/nuvio.sqlite-shm
rsync -a /mnt/backup/nuvio/originals/ /data/nuvio/videos/originals/
rsync -a /mnt/backup/nuvio/thumbs/    /data/nuvio/videos/thumbs/
chown -R 1000:1000 /data/nuvio
docker compose start app
```

Then rebuild the converted copies: open each video in Home Videos and press "Convert again",
or do it for the whole library from the server (replace the password):

```bash
TOKEN=$(curl -s -D - -o /dev/null -X POST http://127.0.0.1:8080/login --data-urlencode 'password=…' | sed -n 's/.*nuvio_session=\([^;]*\).*/\1/p')
curl -s -H "Cookie: nuvio_session=$TOKEN" 'http://127.0.0.1:8080/api/library/videos?limit=500' \
  | grep -o '"id":"[a-f0-9]*"' | cut -d'"' -f4 \
  | xargs -I{} curl -s -o /dev/null -X POST -H "Cookie: nuvio_session=$TOKEN" http://127.0.0.1:8080/api/library/videos/{}/reconvert
```

Proxmox-level snapshots or `vzdump` backups of the whole CT are a good second layer, but they
are not a substitute: they copy the SQLite file mid-write and live on the same host.

## 7. Updating

Day to day, on the server:

```bash
/opt/nuvio-web/deploy/update.sh      # git pull, rebuild image, restart, health check
```

Pulling in new upstream Nuvio releases happens on your dev machine, on the `web` branch:

```bash
git remote add upstream https://github.com/NuvioMedia/NuvioTVSmart.git   # once
git fetch upstream
git checkout web
git merge upstream/main
```

Conflicts are limited to the shared files listed in `PLAN.md` §4.1 (platform adapter, focus
engine, http client, player play method, a few screen methods, `strings.xml`, `package.json`).
Everything web-specific lives in new files (`web/`, `js/platform/web/`,
`js/ui/screens/homeVideos/`, `server/`, `deploy/`) and merges cleanly. After resolving:

```bash
npm test && npm run lint:runtime && npm run build:web
cd server && npm test && cd ..
git push origin web
```

then run `update.sh` on the server. Upstream's TV packaging (`npm run build`, Tizen/webOS
scripts) keeps working untouched, so the fork can still produce TV builds.

## Troubleshooting

| Symptom                                                   | Fix                                                                                                        |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `docker: failed to register layer` / overlay errors in CT | The CT needs `nesting=1,keyctl=1` (step 1.3); reboot it after changing features                            |
| `EACCES` on `/data/...` in `docker compose logs app`      | `chown -R 1000:1000 /data/nuvio` (the container runs as uid 1000)                                          |
| Login works but you are sent back to the login page       | `PUBLIC_URL` must start with `https://` (the cookie is marked Secure) and match the address in the browser |
| Tunnel shows 502                                          | `docker compose ps`: `app` must be healthy; `docker compose logs app`                                      |
| Upload stops at the same percentage every time            | A proxy in front limits request bodies; keep `UPLOAD_CHUNK_BYTES` under its limit (Cloudflare: 100 MB)     |
| Conversions are slow                                      | `CONVERT_CONCURRENCY=1` is right for CPUs; add the GPU (step 1.5) and `FFMPEG_HWACCEL=vaapi`               |
| `MKV from an add-on won't play on Safari`                 | Expected: Safari takes the HLS relay path, which transcodes on the fly; the first seconds take longer      |

## Files

| File                     | Purpose                                                              |
| ------------------------ | -------------------------------------------------------------------- |
| `docker-compose.yml`     | `app` + optional `cloudflared` (`tunnel`) and `caddy` profiles       |
| `.env.example`           | Every setting with its default; copy to `.env`                       |
| `Caddyfile`              | Reverse proxy + automatic certificates for the `caddy` profile       |
| `setup-lxc.sh`           | Debian install script (Docker CE, data dir, clone, seed `.env`)      |
| `backup.sh`              | Nightly backup (SQLite snapshot + originals + thumbs → second disk)  |
| `nuvio-backup.cron`      | Cron entry for `backup.sh`                                           |
| `update.sh`              | Pull, rebuild, restart, health check                                 |
| `verify.sh`              | Post-deploy checklist with curl proofs                               |
| `import-official-env.sh` | Copies the Nuvio cloud settings from an official release into `.env` |
