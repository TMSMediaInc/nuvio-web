# Nuvio Web

Nuvio TV in a browser, with your own home videos built in. One shared family password, works on
laptops and phones, installable as an app. Same Nuvio: add-ons, plugins, resume across devices.
This file is the day-to-day guide; [deploy/README.md](deploy/README.md) covers the server and
[PLAN.md](PLAN.md) the design.

## Signing in

Open the site, type the family password, done. The browser stays signed in for 30 days
("Remember me") or until the tab's cookies are cleared. On a borrowed device use
Settings → **Log out of Nuvio Web**, which also invalidates that session on the server.

Install it as an app for a full-screen, dock/home-screen experience:

- Chrome / Edge (desktop and Android): the install icon in the address bar, or menu → Install.
- iPhone / iPad: Safari → Share → **Add to Home Screen**.

## Adding videos

1. Sidebar → **Home Videos**.
2. Drop files onto the page or press **Choose files**. Pick an album in "Upload into" first if
   you want them sorted straight away.
3. Each file uploads in 40 MB chunks; a closed laptop or a dropped connection resumes where it
   left off when the page is opened again (same browser, within two days).
4. The server reads the recording date from the file, makes a thumbnail and, unless the file
   already plays in browsers (H.264 MP4), converts a web copy. Phone HEVC `.mov` files and
   camcorder MKV/AVI are handled this way. The original is kept untouched.
5. "Ready" means it plays everywhere: the Home screen gets an **All Home Videos** row and one row
   per album, and the video opens like any title, with resume, Continue Watching and the
   Download button on its detail page.

Anything that is not a video is refused; a broken file shows "Conversion failed" with the reason
and a **Convert again** button. Bulk import from the server shell:

```bash
cd /opt/nuvio-web/deploy
docker compose exec app node server/dist/cli/import.js --collection "Summer 2024" /data/incoming/*.mov
```

## Albums (collections)

On the Home Videos screen the chips under the heading are your albums.

- **+ New album** creates one; select an album to **Rename** or **Delete** it (deleting an album
  never deletes videos).
- Open a video → **Add to album…** / the album chip with ✕ removes it. A video can be in several
  albums.
- **Use as album cover** on a video sets the thumbnail shown on the Home screen row.
- **Edit details** changes the title, description and recording date; the grid sorts by date.
- Search and the status filter (Ready / Processing / Failed) narrow the grid.

## Changing the password

The password is stored only as an argon2id hash in `deploy/.env`. To change it, on the server:

```bash
cd /opt/nuvio-web/deploy
docker compose run --rm --no-deps app node server/dist/cli/hash-password.js   # type the new password
nano .env            # replace the NUVIO_PASSWORD_HASH='…' line with the printed one (keep the quotes)
docker compose up -d # restart with the new hash
```

Devices that are already signed in stay signed in. To sign everyone out at the same time, also
replace `SESSION_SECRET` in `.env` with a new random value (`openssl rand -base64 48`) before
the restart; every existing cookie and token becomes invalid.

## Add-ons and plugins

Nuvio's own add-on and plugin systems work unchanged; only torrent/magnet streams are refused
with "This stream type isn't supported in the browser".

- **Add-ons** (Stremio-style catalogs, subtitles, direct streams): Settings → Content & Discovery
  → **Addons** → Manage add-ons. Paste a manifest URL, Save. The Home Videos add-on is pinned
  first and cannot be removed. Cinemeta and OpenSubtitles come preinstalled; remove them if you
  only want family content on the Home screen.
- **Plugins** (scraper repositories): Settings → Content & Discovery → **Plugins** → paste the
  repository URL → Add. Each provider has a **Test** button. Plugin code runs inside a sandbox in
  the browser; its network requests go through the server, which only allows public hosts on
  ports 80 and 443.
- Streams with custom headers, MKV or unusual codecs play through the server relay (remux or
  live transcode); the first seconds take a moment longer. Subtitle files are converted to the
  browser's format on the fly.

Add-ons, plugins, watch progress, collections and settings are synced per Nuvio profile through
the server, so a phone and a laptop see the same state.

## Mouse, keyboard, touch

Everything the TV remote does works with the arrow keys, Enter and Escape. On top of that:

| Key / gesture            | Action                                 |
| ------------------------ | -------------------------------------- |
| Mouse move in the player | Show controls; they hide again on idle |
| Double-click the video   | Toggle full screen                     |
| Space                    | Play / pause                           |
| ← / →                    | Seek                                   |
| F                        | Full screen                            |
| M                        | Mute                                   |
| I                        | Stream info overlay                    |
| PageUp / PageDown        | Previous / next chapter                |
| Escape / Backspace       | Back (on Home: opens the sidebar)      |
| Tap / swipe on phones    | Select / scroll rows                   |

Phones and tablets get a compact layout (smaller cards, stacked panels); the TV layout stays on
wide screens. The browser's own back button follows Nuvio's navigation.

## Limits worth knowing

- Browsers cannot play torrents, so those streams are listed greyed out.
- Safari (macOS and iOS) cannot play MKV directly; such streams take the HLS relay path, which
  transcodes while you watch.
- One shared account: profiles exist (Settings → Profiles), but there is no per-person login.
- Uploads over 20 GB per file are refused (`UPLOAD_MAX_BYTES` on the server).

## Licence

Nuvio Web is a fork of [NuvioTVSmart](https://github.com/NuvioMedia/NuvioTVSmart) and stays
under the GPL-3.0; see [LICENSE](LICENSE). All web-specific code lives in `web/`,
`js/platform/web/`, `js/ui/screens/homeVideos/`, `server/` and `deploy/`.
