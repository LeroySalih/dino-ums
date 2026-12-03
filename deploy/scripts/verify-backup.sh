#!/usr/bin/env bash
# Test-restore a backup without touching live data: decrypts it, restores it
# into scratch databases, counts tables and users, then drops them.
#   scripts/verify-backup.sh                    checks the newest backup
#   scripts/verify-backup.sh 20261203T233000Z   checks that one
#   scripts/verify-backup.sh -k key.txt ...     reads the private key from a file
# Run it once a month, and after changing keys.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/lib-key.sh
parse_key_arg "$@"; set -- "${ARGS[@]}"
backup_dir=$(grep -E '^BACKUP_DIR=' .env 2>/dev/null | cut -d= -f2- | tr -d '"' || true)
backup_dir=${backup_dir:-./backups}
ts="${1:-$(ls -1 "$backup_dir" | grep -E '^20.*Z$' | tail -1)}"
[[ -n "$ts" ]] && test -d "$backup_dir/$ts" || { echo "No backup ${ts:-found} in $backup_dir"; exit 1; }
[[ "$ts" =~ ^20[0-9]{6}T[0-9]{6}Z$ ]] || { echo "Not a backup name: $ts"; exit 1; }
echo "Checking backup $ts"
get_key "$ts"
printf '%s\n' "$KEY" | docker compose exec -T backup /usr/local/bin/verify.sh "/backups/$ts"
unset KEY
