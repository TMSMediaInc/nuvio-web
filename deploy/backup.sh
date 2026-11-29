#!/usr/bin/env bash
# Nightly backup for Nuvio Web. Run on the Docker host (cron, see nuvio-backup.cron):
#   1. consistent SQLite snapshot via the running container (WAL-safe)
#   2. rsync of the snapshot, the original uploads and thumbnails to BACKUP_DEST
#   3. prune snapshots older than BACKUP_KEEP_DAYS
# Converted copies are NOT backed up: "Convert again" in the app rebuilds them.
# Deletions are NOT mirrored by default (set BACKUP_MIRROR=1 to pass --delete), so a video
# removed by mistake is still on the backup disk until you clean it up yourself.
set -euo pipefail

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${ENV_FILE:-${DEPLOY_DIR}/.env}"
if [[ -f "${ENV_FILE}" ]]; then
  # shellcheck disable=SC1090
  set -a; source "${ENV_FILE}"; set +a
fi
DATA_DIR="${DATA_DIR:-/data/nuvio}"
BACKUP_DEST="${BACKUP_DEST:?set BACKUP_DEST in deploy/.env}"
BACKUP_KEEP_DAYS="${BACKUP_KEEP_DAYS:-30}"
BACKUP_MIRROR="${BACKUP_MIRROR:-0}"
STAMP="$(date +%Y%m%d-%H%M%S)"
SNAP_DIR="${DATA_DIR}/backups"
LOCK="/run/lock/nuvio-backup.lock"

exec 9>"${LOCK}"
if ! flock -n 9; then
  echo "another backup is running, exiting"
  exit 0
fi

log() { printf '%s %s\n' "$(date '+%F %T')" "$*"; }

if [[ ! -d "${BACKUP_DEST}" ]]; then
  log "BACKUP_DEST ${BACKUP_DEST} does not exist (disk not mounted?)"
  exit 1
fi

compose() { docker compose -f "${DEPLOY_DIR}/docker-compose.yml" --env-file "${ENV_FILE}" "$@"; }

log "snapshotting database"
mkdir -p "${SNAP_DIR}"
if compose ps --status running app >/dev/null 2>&1 && [[ -n "$(compose ps -q app)" ]]; then
  compose exec -T app node server/dist/cli/backup-db.js "/data/backups/nuvio-${STAMP}.sqlite"
else
  # Container not running: copy the file and its WAL as they are.
  cp -a "${DATA_DIR}/db/nuvio.sqlite" "${SNAP_DIR}/nuvio-${STAMP}.sqlite"
  [[ -f "${DATA_DIR}/db/nuvio.sqlite-wal" ]] && cp -a "${DATA_DIR}/db/nuvio.sqlite-wal" "${SNAP_DIR}/nuvio-${STAMP}.sqlite-wal"
  log "container not running, copied raw database files"
fi

RSYNC_OPTS=(-a --human-readable --stats)
[[ "${BACKUP_MIRROR}" == "1" ]] && RSYNC_OPTS+=(--delete)

log "syncing originals"
mkdir -p "${BACKUP_DEST}"/{originals,thumbs,db}
rsync "${RSYNC_OPTS[@]}" "${DATA_DIR}/videos/originals/" "${BACKUP_DEST}/originals/" | tail -n 3
log "syncing thumbnails"
rsync "${RSYNC_OPTS[@]}" "${DATA_DIR}/videos/thumbs/" "${BACKUP_DEST}/thumbs/" | tail -n 1
log "syncing database snapshots"
rsync -a --delete "${SNAP_DIR}/" "${BACKUP_DEST}/db/" | tail -n 1

log "pruning snapshots older than ${BACKUP_KEEP_DAYS} days"
find "${SNAP_DIR}" -name 'nuvio-*.sqlite*' -mtime +"${BACKUP_KEEP_DAYS}" -delete
log "done: $(du -sh "${BACKUP_DEST}" | cut -f1) in ${BACKUP_DEST}"
