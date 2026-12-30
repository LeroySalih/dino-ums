#!/usr/bin/env bash
# Restore UMS + Keycloak from a backup. Run from the deploy/ folder:
#   scripts/restore.sh                          lists backups
#   scripts/restore.sh 20261203T233000Z         restores that one (asks first)
#   scripts/restore.sh -k key.txt 2026...Z      reads the private key from a file
# Encrypted backups need your backup private key (AGE-SECRET-KEY-...). By
# default you paste it; it is never written to this server's disk.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/lib-key.sh
parse_key_arg "$@"; set -- "${ARGS[@]}"
backup_dir=$(grep -E '^BACKUP_DIR=' .env 2>/dev/null | cut -d= -f2- | tr -d '"' || true)
backup_dir=${backup_dir:-${BACKUP_DIR:-./backups}}
if [[ $# -eq 0 ]]; then
  echo "Backups in $backup_dir:"; ls -1 "$backup_dir" | grep -E '^20.*Z$' || echo "(none)"; exit 0
fi
ts="$1"
[[ "$ts" =~ ^20[0-9]{6}T[0-9]{6}Z$ ]] || { echo "Not a backup name: $ts"; exit 1; }
test -d "$backup_dir/$ts" || { echo "No backup $backup_dir/$ts"; exit 1; }
read -r -p "This REPLACES all current Keycloak and UMS data with backup $ts. Type 'restore' to go on: " ok
[[ "$ok" == "restore" ]] || { echo "Stopped."; exit 1; }
get_key "$ts"
docker compose stop caddy ums keycloak
printf '%s\n' "$KEY" | docker compose run --rm -T --no-deps --entrypoint /usr/local/bin/restore.sh backup "/backups/$ts" || {
  code=$?; unset KEY
  # 75: a backup was in the way for too long and nothing was changed, so UMS opens again as it was.
  # The code stays 75 whatever happens here: the dashboard's tool puts an older backup back on any other.
  # shellcheck disable=SC2086
  [[ $code -ne 75 ]] || docker compose up -d ${OPEN_SERVICES:-} || echo "UMS did not open again: docker compose up -d" >&2
  exit "$code"
}
unset KEY
# Everyone deleted since that backup is deleted again before UMS opens (GDPR rule 31).
scripts/delete-again.sh
echo "Restored $ts. Check: docker compose ps"
