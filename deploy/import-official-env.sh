#!/usr/bin/env bash
# Copies the Nuvio cloud settings (backend URL, publishable key, third-party client
# ids) out of an official NuvioTVSmart release package into deploy/.env, so the web
# build talks to the same backend as the TV apps. Nothing is executed from the
# package; only nuvio.env.js is read. Re-run after upstream releases to pick up changes.
#
#   deploy/import-official-env.sh            # latest release
#   deploy/import-official-env.sh 1.5.1      # a specific tag
#   PACKAGE=/path/to/NuvioTV-Tizen-x.y.z.wgt deploy/import-official-env.sh   # already downloaded
set -euo pipefail

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${ENV_FILE:-${DEPLOY_DIR}/.env}"
REPO="NuvioMedia/NuvioTVSmart"
TAG="${1:-}"
WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT

for tool in curl unzip python3; do
  command -v "${tool}" >/dev/null || { echo "missing ${tool} (apt-get install -y ${tool})" >&2; exit 1; }
done

if [[ -z "${PACKAGE:-}" ]]; then
  if [[ -z "${TAG}" ]]; then
    TAG="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" | python3 -c 'import json,sys; print(json.load(sys.stdin)["tag_name"])')"
  fi
  PACKAGE="${WORK}/NuvioTV-Tizen-${TAG}.wgt"
  echo "downloading NuvioTV-Tizen-${TAG}.wgt from github.com/${REPO}"
  curl -fsSL -o "${PACKAGE}" "https://github.com/${REPO}/releases/download/${TAG}/NuvioTV-Tizen-${TAG}.wgt"
fi

unzip -q -o "${PACKAGE}" nuvio.env.js -d "${WORK}/pkg"
[[ -f "${ENV_FILE}" ]] || touch "${ENV_FILE}"

python3 - "${WORK}/pkg/nuvio.env.js" "${ENV_FILE}" <<'PY'
import json, re, sys
src, env_path = sys.argv[1], sys.argv[2]
text = open(src, encoding="utf-8").read()
match = re.search(r"var values = (\{.*?\});", text, re.S)
if not match:
    sys.exit("could not find the values block in nuvio.env.js")
values = json.loads(match.group(1))
lines = open(env_path, encoding="utf-8").read().splitlines()
present = {line.split("=", 1)[0] for line in lines if "=" in line and not line.startswith("#")}
updated, added = 0, 0
for key, value in values.items():
    if not isinstance(value, str) or not key.isidentifier():
        continue
    rendered = f"{key}='{value}'"
    if key in present:
        lines = [rendered if line.split("=", 1)[0] == key else line for line in lines]
        updated += 1
    else:
        if added == 0:
            lines += ["", "# --- Nuvio cloud settings (deploy/import-official-env.sh) ---"]
        lines.append(rendered)
        added += 1
open(env_path, "w", encoding="utf-8").write("\n".join(lines) + "\n")
print(f"{env_path}: {updated} updated, {added} added (NUVIO_SUPABASE_URL={values.get('NUVIO_SUPABASE_URL', '?')})")
PY
chmod 600 "${ENV_FILE}"
echo "restart to apply:  docker compose up -d"
