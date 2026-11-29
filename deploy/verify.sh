#!/usr/bin/env bash
# Verification checklist for a running Nuvio Web instance. Pure curl, safe to run against
# production (it only creates and then deletes one tiny upload).
#
#   BASE_URL=https://watch.example.com NUVIO_PASSWORD='the family password' deploy/verify.sh
#
# Optional: SAMPLE=/path/to/a/small.mp4 (an upload + conversion round trip is run with it),
#           ADDON_URL=https://v3-cinemeta.strem.io/manifest.json (third-party add-on via /proxy),
#           RELAY_URL=https://host/file.mkv (relay probe of a remote MKV).
# Exit code is the number of failed checks.
set -uo pipefail

BASE_URL="${BASE_URL:-http://localhost:8080}"
BASE_URL="${BASE_URL%/}"
PASSWORD="${NUVIO_PASSWORD:-}"
SAMPLE="${SAMPLE:-}"
ADDON_URL="${ADDON_URL:-https://v3-cinemeta.strem.io/manifest.json}"
RELAY_URL="${RELAY_URL:-}"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT

pass=0
fail=0
ok() { pass=$((pass + 1)); printf '  \033[32mPASS\033[0m %s\n' "$1"; }
ko() { fail=$((fail + 1)); printf '  \033[31mFAIL\033[0m %s (%s)\n' "$1" "$2"; }
skip() { printf '  \033[33mSKIP\033[0m %s (%s)\n' "$1" "$2"; }
section() { printf '\n%s\n' "$1"; }

# code <method> <path> [curl args...] → prints the HTTP status
code() {
  local method="$1" path="$2"
  shift 2
  curl -s -o "${TMP}/body" -w '%{http_code}' -X "${method}" "$@" "${BASE_URL}${path}"
}
# expect <label> <wanted code or a|b list> <got>
expect() {
  local label="$1" want="$2" got="$3"
  if [[ "|${want}|" == *"|${got}|"* ]]; then ok "${label} → ${got}"; else ko "${label}" "wanted ${want}, got ${got}"; fi
}
json() { python3 -c "import json,sys; d=json.load(open('${TMP}/body')); print(eval(sys.argv[1]))" "$1" 2>/dev/null; }

section "Public surface (no session)"
expect "GET /healthz" 200 "$(code GET /healthz)"
expect "GET /login page" 200 "$(code GET /login)"
expect "GET /.well-known/nuvio (custom-server discovery)" 200 "$(code GET /.well-known/nuvio)"
expect "GET /manifest.webmanifest (PWA install)" 200 "$(code GET /manifest.webmanifest)"
expect "GET / as a browser redirects to login" "302|303" "$(code GET / -H 'Accept: text/html')"

section "Every private route rejects requests without a session (401)"
for route in \
  "/api/library/overview" "/api/library/videos" "/api/session" "/addon/manifest.json" \
  "/addon/catalog/movie/hv-all.json" "/media/0000000000000000/play.mp4" "/media/0000000000000000/original" \
  "/proxy?url=https%3A%2F%2Fexample.com%2F" "/relay/probe/$(printf 'https://example.com/a.mkv' | base64 | tr -d '=')" \
  "/plugin/health" "/tracks/aHR0cHM6Ly9leGFtcGxlLmNvbS9hLm1rdg" "/subtitles.vtt?from=https%3A%2F%2Fexample.com%2Fa.srt" \
  "/rest/v1/rpc/get_sync_overview" "/auth/v1/user" "/web.env.js"; do
  expect "GET ${route}" 401 "$(code GET "${route}")"
done
expect "POST /api/uploads" 401 "$(code POST /api/uploads -H 'content-type: application/json' -d '{"name":"x.mp4","size":1}')"
expect "POST /plugin/fetch" 401 "$(code POST /plugin/fetch -H 'content-type: application/json' -d '{"url":"https://example.com"}')"
expect "POST /rest/v1/rpc/sync_push" 401 "$(code POST /rest/v1/rpc/sync_push -H 'content-type: application/json' -d '{}')"

section "Login"
curl -s -D "${TMP}/h" -o /dev/null -X POST --data-urlencode 'password=definitely-not-it' "${BASE_URL}/login"
if grep -qi '^set-cookie: nuvio_session=[^;]' "${TMP}/h"; then ko "wrong password" "a session cookie was set"; else ok "wrong password sets no session cookie"; fi
if [[ -z "${PASSWORD}" ]]; then
  skip "authenticated checks" "set NUVIO_PASSWORD to run them"
else
  status="$(curl -s -o /dev/null -w '%{http_code}' -c "${TMP}/jar" -X POST --data-urlencode "password=${PASSWORD}" "${BASE_URL}/login")"
  if [[ "${status}" == "303" || "${status}" == "302" ]] && grep -q nuvio_session "${TMP}/jar"; then
    ok "login sets the session cookie"
  else
    ko "login" "status ${status}"
  fi
  TOKEN="$(sed -n 's/.*nuvio_session\t\(.*\)/\1/p' "${TMP}/jar" | tail -n 1)"
  C=(-H "Cookie: nuvio_session=${TOKEN}")
  if grep -q 'HttpOnly' "${TMP}/jar" || grep -q '^#HttpOnly' "${TMP}/jar"; then ok "cookie is HttpOnly"; else ko "cookie HttpOnly" "flag missing"; fi
  if [[ "${BASE_URL}" == https://* ]]; then
    if curl -s -D - -o /dev/null -X POST --data-urlencode "password=${PASSWORD}" "${BASE_URL}/login" | grep -qi 'set-cookie:.*secure'; then ok "cookie is Secure over https"; else ko "cookie Secure" "flag missing"; fi
  fi

  section "Authenticated app surface"
  expect "GET /api/library/overview" 200 "$(code GET /api/library/overview "${C[@]}")"
  expect "GET /web.env.js" 200 "$(code GET /web.env.js "${C[@]}")"
  expect "GET /addon/manifest.json (Home Videos add-on)" 200 "$(code GET /addon/manifest.json "${C[@]}")"
  expect "GET /api/session (sync tokens for the app)" 200 "$(code GET /api/session "${C[@]}")"
  expect "GET /auth/v1/user with bearer token" 200 "$(code GET /auth/v1/user -H "Authorization: Bearer $(json "d['access_token']")")"

  section "Outbound guards (open-proxy protection)"
  expect "proxy to 127.0.0.1 is refused" "403|400" "$(code GET '/proxy?url=http%3A%2F%2F127.0.0.1%3A8080%2Fhealthz' "${C[@]}")"
  expect "proxy to 10.0.0.1 is refused" 403 "$(code GET '/proxy?url=http%3A%2F%2F10.0.0.1%2F' "${C[@]}")"
  expect "proxy to 169.254.169.254 (cloud metadata) is refused" 403 "$(code GET '/proxy?url=http%3A%2F%2F169.254.169.254%2F' "${C[@]}")"
  expect "proxy to a non-80/443 port is refused" "403|400" "$(code GET '/proxy?url=https%3A%2F%2Fexample.com%3A8443%2F' "${C[@]}")"
  expect "proxy to a file: URL is refused" 400 "$(code GET '/proxy?url=file%3A%2F%2F%2Fetc%2Fpasswd' "${C[@]}")"
  expect "plugin fetch to a private IP is refused" "403|400" "$(code POST /plugin/fetch "${C[@]}" -H 'content-type: application/json' -d '{"url":"http://192.168.1.1/"}')"
  if [[ -n "${ADDON_URL}" ]]; then
    expect "third-party add-on manifest through /proxy" 200 "$(code GET "/proxy?url=$(python3 -c 'import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1],safe=""))' "${ADDON_URL}")" "${C[@]}")"
  fi
  if [[ -n "${RELAY_URL}" ]]; then
    probe="$(code GET "/relay/probe/$(printf '%s' "${RELAY_URL}" | base64 | tr -d '=\n' | tr '+/' '-_')" "${C[@]}")"
    expect "relay probe of ${RELAY_URL}" 200 "${probe}"
    [[ "${probe}" == 200 ]] && echo "       mode=$(json "d.get('mode')") container=$(json "d.get('container')") codecs=$(json "d.get('videoCodec')")/$(json "d.get('audioCodec')")"
  fi

  section "Chunked upload protocol"
  head -c 300000 /dev/urandom > "${TMP}/blob"
  head -c 100000 "${TMP}/blob" > "${TMP}/chunk1"
  st="$(code POST /api/uploads "${C[@]}" -H 'content-type: application/json' -d '{"name":"verify-probe.mp4","size":300000,"type":"video/mp4"}')"
  expect "create upload session" 201 "${st}"
  UPLOAD_ID="$(json "d['uploadId']")"
  if [[ -n "${UPLOAD_ID}" ]]; then
    expect "PATCH first 100000 bytes" 204 "$(code PATCH "/api/uploads/${UPLOAD_ID}" "${C[@]}" -H 'content-type: application/offset+octet-stream' -H 'Upload-Offset: 0' --data-binary "@${TMP}/chunk1")"
    st="$(code PATCH "/api/uploads/${UPLOAD_ID}" "${C[@]}" -H 'content-type: application/offset+octet-stream' -H 'Upload-Offset: 0' --data-binary "@${TMP}/chunk1")"
    expect "replaying a chunk at a stale offset → 409 with the real offset" 409 "${st}"
    [[ "$(json "d.get('offset')")" == "100000" ]] && ok "server reports offset 100000 for resume" || ko "resume offset" "$(cat "${TMP}/body")"
    expect "GET upload status" 200 "$(code GET "/api/uploads/${UPLOAD_ID}" "${C[@]}")"
    expect "completing early is refused" 409 "$(code POST "/api/uploads/${UPLOAD_ID}/complete" "${C[@]}" -H 'content-type: application/json' -d '{}')"
    expect "cancelling removes the session" 204 "$(code DELETE "/api/uploads/${UPLOAD_ID}" "${C[@]}")"
    expect "cancelled session is gone" 404 "$(code GET "/api/uploads/${UPLOAD_ID}" "${C[@]}")"
  fi

  if [[ -n "${SAMPLE}" && -f "${SAMPLE}" ]]; then
    section "Upload → convert → play → download → delete with ${SAMPLE}"
    size="$(stat -f %z "${SAMPLE}" 2>/dev/null || stat -c %s "${SAMPLE}")"
    name="$(basename "${SAMPLE}")"
    chunk="$(curl -s "${C[@]}" -H 'content-type: application/json' -d "{\"name\":\"${name}\",\"size\":${size}}" "${BASE_URL}/api/uploads" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["uploadId"], d["chunkSize"])')"
    UPLOAD_ID="${chunk%% *}"; CHUNK="${chunk##* }"
    offset=0; failed=0
    while (( offset < size )); do
      tail -c +$((offset + 1)) "${SAMPLE}" | head -c "${CHUNK}" > "${TMP}/chunk"
      st="$(curl -s -o "${TMP}/body" -w '%{http_code}' -X PATCH "${C[@]}" -H 'content-type: application/offset+octet-stream' -H "Upload-Offset: ${offset}" \
        --data-binary "@${TMP}/chunk" "${BASE_URL}/api/uploads/${UPLOAD_ID}")"
      [[ "${st}" == "204" ]] || { failed=1; break; }
      offset=$((offset + CHUNK))
    done
    [[ ${failed} == 0 ]] && ok "uploaded ${size} bytes in $(( (size + CHUNK - 1) / CHUNK )) chunk(s) of ≤${CHUNK}" || ko "chunk upload" "status ${st} at offset ${offset}"
    expect "complete → video created" 201 "$(code POST "/api/uploads/${UPLOAD_ID}/complete" "${C[@]}" -H 'content-type: application/json' -d '{"title":"verify sample"}')"
    VIDEO_ID="$(json "d['video']['id']")"
    for _ in $(seq 1 60); do
      code GET "/api/library/videos/${VIDEO_ID}" "${C[@]}" >/dev/null
      status="$(json "d.get('video', d)['status']")"
      [[ "${status}" == "ready" || "${status}" == "failed" ]] && break
      sleep 2
    done
    if [[ "${status}" == "ready" ]]; then ok "conversion finished (ready)"; else ko "conversion" "status ${status}: $(json "d.get('video', d).get('error')")"; fi
    expect "poster" 200 "$(code GET "/media/${VIDEO_ID}/poster" "${C[@]}")"
    expect "play.mp4 honours Range" 206 "$(code GET "/media/${VIDEO_ID}/play.mp4" "${C[@]}" -H 'Range: bytes=0-1023')"
    curl -s -D "${TMP}/h" -o /dev/null "${C[@]}" "${BASE_URL}/media/${VIDEO_ID}/original?download=1"
    grep -qi 'content-disposition: attachment' "${TMP}/h" && ok "download original is an attachment" || ko "download" "no Content-Disposition"
    expect "the clip is in the add-on catalog" 200 "$(code GET /addon/catalog/movie/hv-all.json "${C[@]}")"
    grep -q "hv:${VIDEO_ID}" "${TMP}/body" && ok "catalog lists hv:${VIDEO_ID}" || ko "catalog" "id missing"
    expect "delete video" 204 "$(code DELETE "/api/library/videos/${VIDEO_ID}" "${C[@]}")"
    expect "media gone after delete" 404 "$(code GET "/media/${VIDEO_ID}/play.mp4" "${C[@]}")"
  else
    skip "upload → convert round trip" "set SAMPLE=/path/to/small.mp4"
  fi

  section "Logout"
  expect "POST /logout" "303|302|204" "$(code POST /logout "${C[@]}")"
  expect "old cookie is rejected afterwards" 401 "$(code GET /api/library/overview "${C[@]}")"

  section "Login rate limit (5 per minute)"
  for _ in 1 2 3 4 5 6; do last="$(code POST /login --data-urlencode 'password=nope' -H 'Accept: application/json')"; done
  expect "6th wrong attempt within a minute" 429 "${last}"
fi

printf '\n%d passed, %d failed\n' "${pass}" "${fail}"
exit "${fail}"
