#!/usr/bin/env bash
# Restore UMS + Keycloak from a backup. Run from the deploy/ folder:
#   scripts/restore.sh                      lists backups
#   scripts/restore.sh 20261203T233000Z     restores that one (asks first)
set -euo pipefail
cd "$(dirname "$0")/.."
backup_dir=$(grep -E '^BACKUP_DIR=' .env 2>/dev/null | cut -d= -f2- | tr -d '"' || true)
backup_dir=${backup_dir:-./backups}
if [[ $# -eq 0 ]]; then
  echo "Backups in $backup_dir:"; ls -1 "$backup_dir" | grep -E '^20.*Z$' || echo "(none)"; exit 0
fi
ts="$1"
[[ -d "$backup_dir/$ts" ]] || { echo "No backup $backup_dir/$ts"; exit 1; }
read -r -p "This REPLACES all current Keycloak and UMS data with backup $ts. Type 'restore' to go on: " ok
[[ "$ok" == "restore" ]] || { echo "Stopped."; exit 1; }
docker compose stop caddy ums keycloak
docker compose run --rm --no-deps --entrypoint /usr/local/bin/restore.sh backup "/backups/$ts"
docker compose up -d
echo "Restored $ts. Check: docker compose ps"
