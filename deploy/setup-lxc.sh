#!/usr/bin/env bash
# One-time setup inside a fresh Debian 12/13 container or VM on Proxmox:
# installs Docker CE + compose plugin, git and rsync, creates the data directory and
# seeds deploy/.env. Safe to re-run. Run as root:
#   bash setup-lxc.sh            (from a clone)        or
#   apt-get update && apt-get install -y curl   # the Debian template has no curl
#   bash <(curl -fsSL <raw url of this file>)
set -euo pipefail

REPO_URL="${REPO_URL:-}"                 # e.g. https://github.com/<you>/nuvio-web.git (set when piping via curl)
REPO_BRANCH="${REPO_BRANCH:-web}"
INSTALL_DIR="${INSTALL_DIR:-/opt/nuvio-web}"
DATA_DIR="${DATA_DIR:-/data/nuvio}"

if [[ $EUID -ne 0 ]]; then
  echo "Run as root (sudo -i)." >&2
  exit 1
fi

echo "==> Packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl git rsync gnupg unzip python3 >/dev/null

if ! command -v docker >/dev/null 2>&1; then
  echo "==> Docker CE (official apt repository)"
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  . /etc/os-release
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian ${VERSION_CODENAME} stable" \
    >/etc/apt/sources.list.d/docker.list
  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin >/dev/null
  systemctl enable --now docker
fi
docker --version
docker compose version

echo "==> Data directory ${DATA_DIR}"
mkdir -p "${DATA_DIR}"/{db,videos,uploads,backups}
# The container runs as uid 1000 (node).
chown -R 1000:1000 "${DATA_DIR}"

if [[ ! -d "${INSTALL_DIR}/.git" ]]; then
  if [[ -z "${REPO_URL}" ]]; then
    echo "==> No clone at ${INSTALL_DIR} and REPO_URL is empty: clone the repo there yourself, e.g." >&2
    echo "    git clone -b ${REPO_BRANCH} https://github.com/<you>/nuvio-web.git ${INSTALL_DIR}" >&2
  else
    echo "==> Cloning ${REPO_URL} (${REPO_BRANCH}) into ${INSTALL_DIR}"
    git clone -b "${REPO_BRANCH}" "${REPO_URL}" "${INSTALL_DIR}"
  fi
fi

if [[ -d "${INSTALL_DIR}/deploy" && ! -f "${INSTALL_DIR}/deploy/.env" ]]; then
  echo "==> Seeding ${INSTALL_DIR}/deploy/.env"
  cp "${INSTALL_DIR}/deploy/.env.example" "${INSTALL_DIR}/deploy/.env"
  sed -i "s|^DATA_DIR=.*|DATA_DIR=${DATA_DIR}|" "${INSTALL_DIR}/deploy/.env"
  sed -i "s|^SESSION_SECRET=.*|SESSION_SECRET=$(openssl rand -base64 48 | tr -d '\n')|" "${INSTALL_DIR}/deploy/.env"
  chmod 600 "${INSTALL_DIR}/deploy/.env"
fi

cat <<MSG

Done. Next:
  1. cd ${INSTALL_DIR}/deploy && nano .env
       PUBLIC_URL, COMPOSE_PROFILES, TUNNEL_TOKEN (or SITE_HOST), BACKUP_DEST
  2. docker compose build
  3. docker compose run --rm --no-deps app node server/dist/cli/hash-password.js
       → paste the hash into NUVIO_PASSWORD_HASH in .env
  4. docker compose up -d && docker compose logs -f
MSG
