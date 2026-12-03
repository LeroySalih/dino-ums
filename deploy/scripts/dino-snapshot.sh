#!/usr/bin/env bash
# Loads a read-only copy of DINO's roster tables into this server's Postgres,
# as the database dino_snapshot, for the DINO import (scripts/dino-import.sh).
# Run from deploy/ on the UMS server. Runbook: docs/runbooks/dino-migration.md.
#
#   scripts/dino-snapshot.sh            fetch DINO's hourly backup from the KSA
#                                       backup server (needs `ssh -A` agent
#                                       forwarding), then load it
#   scripts/dino-snapshot.sh FILE       load a postgres_dino_*.dump.gz.gpg you
#                                       already copied to this server
#   scripts/dino-snapshot.sh --drop     delete dino_snapshot (after cut-over)
#
# DINO itself is never touched: its own backup job already pushes an encrypted
# dump to the backup server every hour. You type DINO's BACKUP_PASSPHRASE at
# gpg's prompt; it is never saved. The full decrypted dump exists only in a
# private temp folder for the length of this script. Only the six roster
# tables (no marks, no work, no files) go into dino_snapshot, which is not in
# UMS's backups. Prints table names and row counts only.
set -euo pipefail
cd "$(dirname "$0")/.."

BACKUP_HOST=${DINO_BACKUP_HOST:-leroy@149.104.105.55}
BACKUP_PORT=${DINO_BACKUP_PORT:-2223}
BACKUP_PATH=${DINO_BACKUP_PATH:-prod-mirror/backups/hourly/postgres_dino_hourly.dump.gz.gpg}
# pg_restore must be at least the version that made the dump (DINO runs 17).
PG_CLIENT_IMAGE=${PG_CLIENT_IMAGE:-postgres:17-alpine}
TABLES=(profiles user_roles groups group_membership timetable_slot_groups pupil_sign_in_history)

psql_admin() { docker compose exec -T postgres psql -U postgres -v ON_ERROR_STOP=1 -q "$@"; }

if [[ "${1:-}" == "--drop" ]]; then
  psql_admin -c "drop database if exists dino_snapshot with (force)"
  echo "dino_snapshot dropped."
  exit 0
fi

command -v gpg >/dev/null || { echo "gpg is not installed: sudo apt install gnupg"; exit 1; }

tmp=$(mktemp -d)
chmod 700 "$tmp"
trap 'rm -rf "$tmp"' EXIT

if [[ $# -ge 1 ]]; then
  src="$1"
  [[ -f "$src" ]] || { echo "No file $src"; exit 1; }
else
  [[ -n "${SSH_AUTH_SOCK:-}" ]] || { echo "No SSH agent here. Connect with: ssh -A ums   (then run this again)"; exit 1; }
  echo "Fetching DINO's hourly backup from $BACKUP_HOST ..."
  # No -q: ssh's own error (host key, permission, network) must show. The
  # first connection from this server records the backup server's host key.
  if ! scp -P "$BACKUP_PORT" -o BatchMode=yes -o StrictHostKeyChecking=accept-new \
      "$BACKUP_HOST:$BACKUP_PATH" "$tmp/dino.dump.gz.gpg"; then
    echo "Could not fetch the backup. Test the connection with:"
    echo "  ssh -v -p $BACKUP_PORT $BACKUP_HOST ls -l $BACKUP_PATH"
    exit 1
  fi
  src="$tmp/dino.dump.gz.gpg"
  echo "Backup taken at: $(date -u -r "$src" '+%Y-%m-%d %H:%M UTC') (file time)"
fi

echo "Decrypting (type DINO's BACKUP_PASSPHRASE) ..."
gpg --quiet --decrypt --pinentry-mode loopback "$src" | gunzip > "$tmp/dino.dump"
[[ "$src" == "$tmp/"* ]] && rm -f "$src"

restore_args=(--no-owner --no-privileges --no-comments --section=pre-data --section=data -f -)
for t in "${TABLES[@]}"; do restore_args+=(-t "$t"); done

echo "Loading the roster tables into dino_snapshot ..."
psql_admin -c "drop database if exists dino_snapshot with (force)" -c "create database dino_snapshot"
# Tables and rows only: no indexes, keys or triggers (post-data), nothing else
# from DINO. Lines a PostgreSQL 16 server does not know are dropped.
docker run --rm -i --network none -v "$tmp:/in:ro" "$PG_CLIENT_IMAGE" \
    pg_restore "${restore_args[@]}" /in/dino.dump \
  | sed -e '/^SET transaction_timeout/d' -e '/^\\restrict /d' -e '/^\\unrestrict /d' \
  | psql_admin -d dino_snapshot --single-transaction >/dev/null
rm -f "$tmp/dino.dump"

# The UMS role may read it, nothing more. The import also opens it read-only.
psql_admin -d dino_snapshot <<'SQL'
revoke all on database dino_snapshot from public;
grant connect on database dino_snapshot to ums;
grant usage on schema public to ums;
grant select on all tables in schema public to ums;
SQL

echo "dino_snapshot loaded:"
for t in "${TABLES[@]}"; do
  printf '  %-24s %s rows\n' "$t" "$(psql_admin -d dino_snapshot -tAc "select count(*) from public.$t")"
done
