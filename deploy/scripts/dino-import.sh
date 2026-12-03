#!/usr/bin/env bash
# Runs the DINO import or the shadow check against dino_snapshot (made by
# scripts/dino-snapshot.sh). Run from deploy/ on the UMS server.
# Runbook: docs/runbooks/dino-migration.md.
#
#   scripts/dino-import.sh dry-run [--leavers=import]   full import in a transaction, rolled back
#   scripts/dino-import.sh import  [--leavers=import]   the real import (asks first)
#   scripts/dino-import.sh compare [--leavers=import]   shadow check: lists every difference
#
# Settings come from .env: IMPORT_SCHOOL_NAME, IMPORT_SCHOOL_CODE,
# IMPORT_SCHOOL_DOMAIN, IMPORT_COUNTRY, IMPORT_PLATFORM_ADMIN_EMAILS.
# Output shows people as id + first name + family initial only, never emails.
# PIN cards (pupils with no email) go to deploy/import-out/, readable by you only.
set -euo pipefail
cd "$(dirname "$0")/.."

mode=${1:-}; shift || true
case "$mode" in
  dry-run|import|compare) ;;
  *) sed -n '2,15p' "$0"; exit 2 ;;
esac

# Value of KEY in .env: last line wins; strips a CR, an unquoted " # comment",
# surrounding spaces and one pair of quotes.
envval() {
  { grep -E "^[[:space:]]*$1=" .env || true; } | tail -n 1 | cut -d= -f2- | tr -d '\r' \
    | sed -E -e 's/^[[:space:]]+//' \
             -e '/^["'"'"']/!s/[[:space:]]+#.*$//' \
             -e 's/[[:space:]]+$//' \
             -e 's/^"(.*)"$/\1/' -e "s/^'(.*)'\$/\\1/"
}
for k in IMPORT_SCHOOL_NAME IMPORT_SCHOOL_CODE IMPORT_SCHOOL_DOMAIN IMPORT_PLATFORM_ADMIN_EMAILS UMS_DB_PASSWORD; do
  [[ -n "$(envval "$k")" ]] || { echo "Set $k in .env first (see .env.example)."; exit 1; }
done
docker compose exec -T postgres psql -U postgres -tAc "select 1 from pg_database where datname = 'dino_snapshot'" | grep -q 1 \
  || { echo "No dino_snapshot database. Run scripts/dino-snapshot.sh first."; exit 1; }

install -d -m 700 import-out
country=$(envval IMPORT_COUNTRY); country=${country:-SA}

run=(docker compose run --rm --no-deps -T
  --user "$(id -u):$(id -g)"
  -v "$PWD/import-out:/out"
  -e DINO_DATABASE_URL="postgres://ums:$(envval UMS_DB_PASSWORD)@postgres:5432/dino_snapshot"
  -e IMPORT_SCHOOL_NAME="$(envval IMPORT_SCHOOL_NAME)"
  -e IMPORT_SCHOOL_CODE="$(envval IMPORT_SCHOOL_CODE)"
  -e IMPORT_SCHOOL_DOMAIN="$(envval IMPORT_SCHOOL_DOMAIN)"
  -e IMPORT_COUNTRY="$country"
  -e IMPORT_PLATFORM_ADMIN_EMAILS="$(envval IMPORT_PLATFORM_ADMIN_EMAILS)"
  -e IMPORT_OUT_DIR=/out
  ums)

case "$mode" in
  dry-run) "${run[@]}" node scripts/import-dino.js --dry-run "$@" ;;
  compare) "${run[@]}" node scripts/compare-dino.js "$@" ;;
  import)
    read -r -p "Import DINO into live UMS as school '$(envval IMPORT_SCHOOL_CODE)'? Take a backup first (scripts/backup-now.sh). Type 'import' to go on: " ok
    [[ "$ok" == "import" ]] || { echo "Stopped."; exit 1; }
    "${run[@]}" node scripts/import-dino.js "$@"
    ls -1 import-out/*.csv 2>/dev/null | sed 's/^/  PIN cards: /' || true
    ;;
esac
