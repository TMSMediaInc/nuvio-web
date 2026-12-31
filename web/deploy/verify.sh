#!/usr/bin/env bash
# Checks a running Nuvio Web: nothing opens without the password, and (with NUVIO_PASSWORD set) the app does with it.
#   web/deploy/verify.sh https://watch.nmkucher.com
set -uo pipefail
base="${1:-http://127.0.0.1:8080}"; base="${base%/}"
jar="$(mktemp)"; trap 'rm -f "${jar}"' EXIT
failed=0
check() { # label, wanted status(es), curl arguments
  local label="$1" wanted="$2" got; shift 2
  got="$(curl -s -o /dev/null -w '%{http_code}' "$@")"
  if [[ " ${wanted} " == *" ${got} "* ]]; then printf 'ok    %s (%s)\n' "${label}" "${got}"; else printf 'FAIL  %s: got %s, wanted %s\n' "${label}" "${got}" "${wanted}"; failed=1; fi
}
check "health" 200 "${base}/healthz"
check "login page" 200 "${base}/login"
check "app redirects to login" "302 303" -H 'Accept: text/html' "${base}/"
for path in /config.js /nuvio.js /player.js /vendor/quickjs.js /nuvio/session "/net?url=https%3A%2F%2Fexample.com" /relay/probe/d=https%3A%2F%2Fexample.com/a.mkv /relay/hls/00000000000000000000000000000000/index.m3u8 /tracks/x /nuvio/backend/auth/v1/user; do
  check "closed without password: ${path}" "401 302 303" "${base}${path}"
done
if [[ -n "${NUVIO_PASSWORD:-}" ]]; then
  check "password opens the app" "302 303" -c "${jar}" --data-urlencode "password=${NUVIO_PASSWORD}" "${base}/login"
  check "app page" 200 -b "${jar}" "${base}/"
  check "settings" 200 -b "${jar}" "${base}/config.js"
  check "home network is out of reach" "400 403" -b "${jar}" -H 'x-nuvio-net: 1' "${base}/net?url=http%3A%2F%2F192.168.1.1%2F"
  check "server itself is out of reach" "400 403" -b "${jar}" -H 'x-nuvio-net: 1' "${base}/net?url=http%3A%2F%2F127.0.0.1%3A8080%2Fhealthz"
  check "outside sites are reachable" 200 -b "${jar}" -H 'x-nuvio-net: 1' "${base}/net?url=https%3A%2F%2Fv3-cinemeta.strem.io%2Fmanifest.json"
fi
exit "${failed}"
