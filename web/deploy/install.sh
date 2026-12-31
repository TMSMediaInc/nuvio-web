#!/usr/bin/env bash
# Installs or updates Nuvio Web on the home server. Run as root in the container that has Docker.
#   first time: moves over from the old site in /opt/nuvio-web, keeping its password and settings
#   later:      downloads the newest build and restarts
#   rollback:   install.sh --rollback   goes back to the previous build (to the old site if there is none)
#   old site:   install.sh --old-site   stops this one and starts the old site again
# The old site's folder and data are never changed. If the new one does not start, the previous one comes back.
set -euo pipefail

REPO="${REPO:-TMSMediaInc/nuvio-web}"
BRANCH="${BRANCH:-desktop}"
RELEASE="${RELEASE:-https://github.com/${REPO}/releases/download/web-latest}"
FILES="${FILES:-https://raw.githubusercontent.com/${REPO}/${BRANCH}/web/deploy}"
DIR="${DIR:-/opt/nuvio}"
OLD="${OLD:-/opt/nuvio-web/deploy}"

say() { printf '\n==> %s\n' "$*"; }
new() { docker compose --project-directory "${DIR}" -f "${DIR}/docker-compose.yml" "$@"; }
old() { docker compose --project-directory "${OLD}" -f "${OLD}/docker-compose.yml" "$@"; }
has_image() { docker image inspect "$1" >/dev/null 2>&1; }
setting() { sed -n "s/^$1=//p" "${DIR}/.env" | tail -n 1 | tr -d "\"'"; }

old_site() {
  [[ -f "${OLD}/docker-compose.yml" ]] || { echo "There is no old site in ${OLD}." >&2; return 1; }
  say "Going back to the old site"
  new down || true
  old up -d
}
restore() {
  if has_image nuvio-web:previous; then
    say "Going back to the previous build"
    docker tag nuvio-web:previous nuvio-web:latest
    new up -d --remove-orphans
  else
    old_site
    docker rmi nuvio-web:latest >/dev/null 2>&1 || true
  fi
}

[[ ${EUID} -eq 0 ]] || { echo "Run this as root." >&2; exit 1; }
command -v docker >/dev/null || { echo "Docker is not installed here. Is this the right container?" >&2; exit 1; }
case "${1:-}" in
  "") ;;
  --rollback) restore; exit ;;
  --old-site) old_site; exit ;;
  *) echo "Unknown option: $1" >&2; exit 1 ;;
esac

mkdir -p "${DIR}"
if [[ ! -f "${DIR}/.env" ]]; then
  [[ -f "${OLD}/.env" ]] || { echo "No settings found in ${DIR}/.env or ${OLD}/.env." >&2; exit 1; }
  say "Copying the password and settings from the old site"
  install -m 600 "${OLD}/.env" "${DIR}/.env"
fi
for key in NUVIO_PASSWORD_HASH SESSION_SECRET NUVIO_SUPABASE_URL NUVIO_SUPABASE_ANON_KEY PUBLIC_URL; do
  [[ -n "$(setting "${key}")" ]] || { echo "${key} is missing in ${DIR}/.env" >&2; exit 1; }
done

say "Downloading the newest build"
work="$(mktemp -d -p "${DIR}")"
trap 'rm -rf "${work}"' EXIT
curl -fL --retry 3 --progress-bar -o "${work}/image.tar.gz" "${RELEASE}/nuvio-web.tar.gz"
curl -fsSL --retry 3 -o "${work}/image.sha256" "${RELEASE}/nuvio-web.tar.gz.sha256"
(cd "${work}" && echo "$(cut -d' ' -f1 image.sha256)  image.tar.gz" | sha256sum -c -)
curl -fsSL --retry 3 -o "${work}/docker-compose.yml" "${FILES}/docker-compose.yml"
curl -fsSL --retry 3 -o "${work}/install.sh" "${FILES}/install.sh"

outdated="$(docker image inspect -f '{{.Id}}' nuvio-web:previous 2>/dev/null || true)"
if has_image nuvio-web:latest; then docker tag nuvio-web:latest nuvio-web:previous; fi
gunzip -c "${work}/image.tar.gz" | docker load
install -m 644 "${work}/docker-compose.yml" "${DIR}/docker-compose.yml"
install -m 755 "${work}/install.sh" "${DIR}/install.sh.new" && mv "${DIR}/install.sh.new" "${DIR}/install.sh"

data="$(setting DATA_DIR)"; data="${data:-/data/nuvio}"
mkdir -p "${data}/db" && chown 1000:1000 "${data}" "${data}/db"

if [[ -f "${OLD}/docker-compose.yml" && -n "$(old ps -q 2>/dev/null)" ]]; then
  say "Stopping the old site (its files stay)"
  old --profile tunnel --profile caddy down
fi

say "Starting Nuvio"
if ! new up -d --remove-orphans --wait --wait-timeout 90; then
  new logs --tail 40 app || true
  if restore; then echo "The new version did not start, so the previous one is back." >&2
  else echo "The new version did not start, and there was nothing to go back to." >&2; fi
  exit 1
fi
if [[ -n "${outdated}" ]]; then docker rmi "${outdated}" >/dev/null 2>&1 || true; fi
say "Done. Nuvio is running at $(setting PUBLIC_URL)"
