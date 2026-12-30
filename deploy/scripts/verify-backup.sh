#!/usr/bin/env bash
# Test-restore a backup without touching live data: decrypts it, restores it
# into scratch databases, counts tables and users, then drops them. Then checks
# that this server's UMS_FIELD_KEYS opens the encrypted fields in it.
#   scripts/verify-backup.sh                    checks the newest backup
#   scripts/verify-backup.sh 20261203T233000Z   checks that one
#   scripts/verify-backup.sh -k key.txt ...     reads the private key from a file
# Run it once a month, and after changing keys.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/lib-key.sh
parse_key_arg "$@"; set -- "${ARGS[@]}"
backup_dir=$(grep -E '^BACKUP_DIR=' .env 2>/dev/null | cut -d= -f2- | tr -d '"' || true)
backup_dir=${backup_dir:-${BACKUP_DIR:-./backups}}
ts="${1:-$(ls -1 "$backup_dir" | grep -E '^20.*Z$' | tail -1)}"
[[ -n "$ts" ]] && test -d "$backup_dir/$ts" || { echo "No backup ${ts:-found} in $backup_dir"; exit 1; }
[[ "$ts" =~ ^20[0-9]{6}T[0-9]{6}Z$ ]] || { echo "Not a backup name: $ts"; exit 1; }
echo "Checking backup $ts"
get_key "$ts"
# The encrypted fields stay in memory, and nothing prints them. Only UMS has the key that opens them, so a
# throwaway UMS container tries it: with UMS_FIELD_KEYS as it is in .env now, as after a real restore.
sealed=$(printf '%s\n' "$KEY" | docker compose exec -T backup /usr/local/bin/verify.sh "/backups/$ts" --sealed)
unset KEY
if ! printf '%s' "$sealed" | docker compose run --rm -T --no-deps ums node scripts/check-field-key.js; then
  echo "NOT OK: the backup itself restores, but the check of the encrypted fields failed (above)." >&2
  exit 1
fi
