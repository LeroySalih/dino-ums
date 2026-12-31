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

# Caddy carries every site on the server, so nothing is stopped until the restore can really start. Its container first takes
# the lock (waiting for a backup that is being made) and tries the backup and the key, then says "restore: ready". It keeps
# the lock until it ends, so no backup starts in between. If this script is cut off before "go", nothing is changed.
talk="$(mktemp -d)"; trap 'rm -rf "$talk"' EXIT
mkfifo "$talk/in"; exec 3<>"$talk/in"   # the key goes through this pipe and is never on the disk
{ [[ -z "$KEY" ]] || printf '%s\n' "$KEY"; echo .; } >&3
unset KEY
set +e
docker compose run --rm -T --no-deps --entrypoint /usr/local/bin/restore.sh backup ask "/backups/$ts" <"$talk/in" 3>&- | while IFS= read -r line; do
  printf '%s\n' "$line"
  [[ "$line" == "restore: ready" ]] || continue
  kill -0 $$ 2>/dev/null || { echo no >&3; break; }   # nobody would open the sites again
  touch "$talk/stopped"
  if docker compose stop caddy ums keycloak </dev/null 3>&-; then echo go >&3; else echo no >&3; fi
done
code=${PIPESTATUS[0]}
set -e
exec 3>&-
if [[ $code -ne 0 ]]; then
  # 75: nothing was changed. What was stopped opens again as it was, and the code stays 75 whatever happens then: the
  # dashboard's tool puts an older backup back on any other.
  # shellcheck disable=SC2086
  [[ $code -ne 75 || ! -e "$talk/stopped" ]] || docker compose up -d ${OPEN_SERVICES:-} || echo "UMS did not open again: docker compose up -d" >&2
  exit "$code"
fi
# Everyone deleted since that backup is deleted again before UMS opens (GDPR rule 31).
scripts/delete-again.sh
echo "Restored $ts. Check: docker compose ps"
