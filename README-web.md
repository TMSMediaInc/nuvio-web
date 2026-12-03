# Nuvio Web

Nuvio TV in a browser, with your own home videos built in. One shared family password, works on
laptops and phones, installable as an app. Same Nuvio: add-ons, plugins, resume across devices.
This file is the day-to-day guide; [deploy/README.md](deploy/README.md) covers the server and
[PLAN.md](PLAN.md) the design.

## Signing in

Two doors, like a TV in a locked house:

1. **The family password** opens the site. The browser stays signed in for 30 days ("Remember
   me") or until the tab's cookies are cleared. On a borrowed device use Settings → **Log out of
   Nuvio Web**, which also invalidates that session on the server.
2. **Your Nuvio account**, exactly as on a TV: the app shows a short code and a QR. Press
   **Open the sign-in page** (or scan the QR with your phone), sign in at nuvio.tv with your
   normal email and password, enter the code, and the app picks up your account within a few
   seconds. Your add-ons, plugins, profiles, collections and watch progress then sync with every
   other Nuvio device. Sign out of the account from Settings → Account, as on a TV.

Each family member can use their own Nuvio account on their own device; the family password is
only the lock on the door.

Every page uses the Nuvio mobile app's layout on every screen size: a floating bottom bar
(Home, Search, Library, Settings) instead of the TV sidebar, pushed screens such as a title or its
sources with a round **Back** button in the top-left corner, and single-column settings, sources
and sign-in pages that are centred on wide screens. Tablets and desktops get the same pages with
larger cards and text. Reloading the page reopens the screen you were on and keeps your profile
(Settings → Advanced → Remember Last Profile turns that off). The Home Videos upload screen lives
under Settings → Content & Discovery.

**The player on a phone** is the mobile app's player: Back top-left, Lock and Full screen
top-right, replay 10 s / play / forward 10 s in the middle, the title, a draggable seek bar and
the Subtitles, Audio, Chapters, Sources, Episodes, Speed, Aspect and Info buttons at the bottom.
Tap the video to show or hide the controls, double-tap the left or right side to jump 10 s (keep
tapping to add up), drag sideways to scrub, drag up or down on the right for volume and on the
left for brightness, and hold the video to play at 2× while you hold. Starting a source goes full
screen in landscape on Android; on an iPhone, Safari only allows the video itself to go full
screen, which the Full screen button does with Apple's player. On a computer the TV controls
stay, with Back top-left, a Full screen button next to the time, double-click and the F key.

Install it as an app for a full-screen, dock/home-screen experience:

- Chrome / Edge (desktop and Android): the install icon in the address bar, or menu → Install.
- iPhone / iPad: Safari → Share → **Add to Home Screen**.

## Adding videos

1. Settings → **Content & Discovery** → **Home Videos** (the upload and album screen).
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

- **Add-ons** (Stremio-style catalogs, subtitles, direct streams): the ones on your Nuvio
  account appear automatically once you sign in; manage them at nuvio.tv/account or under
  Settings → Content & Discovery → **Addons**. The Home Videos add-on is pinned first on this
  site and cannot be removed; it is not pushed to your other devices.
- **Plugins** (scraper repositories): Settings → Content & Discovery → **Plugins** → paste the
  repository URL → Add. Each provider has a **Test** button. Plugin code runs inside a sandbox in
  the browser; its network requests go through the server, which only allows public hosts on
  ports 80 and 443.
- Streams the browser cannot play as-is (MKV, AC3/EAC3/DTS audio, HEVC on browsers without
  hardware decoding, more than one audio track) play through the server relay: the video is
  passed through untouched whenever possible and the audio is converted on the fly, so the first
  seconds take a moment longer. Every audio track of the file appears in the player's **Audio**
  menu and embedded text subtitles in the **Subtitles** menu, as on a TV. Seeking anywhere works;
  a jump far ahead takes a few seconds while the relay starts there.
- Trakt, SIMKL, MDBList and Debrid sign-ins show an **Open the sign-in page** button next to the
  code, since the "other device" is this browser.

Add-ons, plugins, watch progress, collections and settings are synced per Nuvio profile through
the server, so a phone and a laptop see the same state.

## Mouse, keyboard, touch

Everything the TV remote does works with the arrow keys, Enter and Escape. On top of that:

| Key / gesture             | Action                                 |
| ------------------------- | -------------------------------------- |
| Mouse move in the player  | Show controls; they hide again on idle |
| Back button (top-left)    | Leave the screen, as the TV Back key   |
| ⛶ button next to the time | Full screen on / off                   |
| Double-click the video    | Toggle full screen                     |
| Space                     | Play / pause                           |
| ← / →                     | Seek                                   |
| F                         | Full screen                            |
| M                         | Mute                                   |
| I                         | Stream info overlay                    |
| PageUp / PageDown         | Previous / next chapter                |
| Escape / Backspace        | Back (on Home: opens the sidebar)      |
| Tap / swipe on phones     | Select / scroll rows                   |

Only the player differs by device: phones get the touch player (tap, double-tap, drag gestures),
computers keep the TV control bar with mouse and keyboard. On an iPhone the browser only allows
sound from a recent tap; if it refuses, playback starts muted and the next tap on the player
unmutes it ("Muted · tap to unmute"). The browser's own back button follows Nuvio's navigation.

## Limits worth knowing

- Browsers cannot play torrents, so those streams are listed greyed out.
- Sources with a very high bitrate or 4K HEVC on a browser without hardware HEVC decoding are
  re-encoded by the server's CPU (≤1080p); on the 4-core container that is roughly real time, so
  the stream may stall. Safari and most Chrome installs decode HEVC natively and skip this.
- Only two relay conversions run at once (`RELAY_MAX_CONCURRENT`): a third viewer waits.
- The family password is shared; Nuvio accounts and profiles are per person, as on a TV.
- Uploads over 20 GB per file are refused (`UPLOAD_MAX_BYTES` on the server).

## Licence

Nuvio Web is a fork of [NuvioTVSmart](https://github.com/NuvioMedia/NuvioTVSmart) and stays
under the GPL-3.0; see [LICENSE](LICENSE). All web-specific code lives in `web/`,
`js/platform/web/`, `js/ui/screens/homeVideos/`, `server/` and `deploy/`.
