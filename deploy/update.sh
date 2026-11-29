#!/usr/bin/env bash
# Pull the latest `web` branch, rebuild the image and restart with no data loss.
# Upstream (NuvioMedia) merges happen on your dev machine, see README.md "Updating".
set -euo pipefail
DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "${DEPLOY_DIR}/.."
echo "==> git pull"
git pull --ff-only
cd "${DEPLOY_DIR}"
echo "==> building image"
docker compose build --pull
echo "==> restarting"
docker compose up -d --remove-orphans
docker image prune -f >/dev/null
docker compose ps
echo "==> health"
sleep 3
curl -fsS "http://127.0.0.1:${APP_PORT:-8080}/healthz" && echo
