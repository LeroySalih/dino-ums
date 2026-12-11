#!/usr/bin/env bash
# Makes or re-syncs the test school "BISAK (Test)": the same classes, class
# sizes, staff roles, apps and licensed classes as BISAK (Senior), with
# made-up people only. Run from deploy/ on the UMS server, after deploy.sh.
# Runbook: docs/runbooks/test-school.md.
#
#   scripts/test-school.sh dry-run   everything in a transaction, rolled back; Keycloak untouched
#   scripts/test-school.sh sync      make it, or bring it back in step (asks first)
#   scripts/test-school.sh compare   list any difference in shape from the real school
#   scripts/test-school.sh reset [--dry-run] --class 26-6H --admin a@x.org --teacher t@x.org --pupil p@x.org
#                                    delete every class and person in the test school, then add only
#                                    these logins and one class (asks first unless --dry-run)
#
# Optional .env settings: TEST_SCHOOL_FROM (default bisak-s), TEST_SCHOOL_NAME
# (default "BISAK (Test)"), TEST_SCHOOL_CODE (default bisak-test).
# New test logins go to deploy/test-school-out/, readable by you only.
set -euo pipefail
cd "$(dirname "$0")/.."

mode=${1:-}; shift || true
case "$mode" in
  dry-run|sync|compare|reset) ;;
  *) sed -n '2,16p' "$0"; exit 2 ;;
esac

# Value of KEY in .env (same rules as dino-import.sh).
envval() {
  { grep -E "^[[:space:]]*$1=" .env || true; } | tail -n 1 | cut -d= -f2- | tr -d '\r' \
    | sed -E -e 's/^[[:space:]]+//' \
             -e '/^["'"'"']/!s/[[:space:]]+#.*$//' \
             -e 's/[[:space:]]+$//' \
             -e 's/^"(.*)"$/\1/' -e "s/^'(.*)'\$/\\1/"
}
from=$(envval TEST_SCHOOL_FROM); from=${from:-bisak-s}
name=$(envval TEST_SCHOOL_NAME); name=${name:-BISAK (Test)}
code=$(envval TEST_SCHOOL_CODE); code=${code:-bisak-test}

install -d -m 700 test-school-out
run=(docker compose run --rm --no-deps -T
  --user "$(id -u):$(id -g)"
  -v "$PWD/test-school-out:/out"
  -e TEST_SCHOOL_FROM="$from"
  -e TEST_SCHOOL_NAME="$name"
  -e TEST_SCHOOL_CODE="$code"
  -e TEST_SCHOOL_OUT_DIR=/out
  ums)

case "$mode" in
  dry-run) "${run[@]}" node scripts/test-school.js --dry-run ;;
  compare) "${run[@]}" node scripts/test-school.js --compare ;;
  sync)
    read -r -p "Make or re-sync test school '$name' ($code) from $from in live UMS? Take a backup first (scripts/backup-now.sh). Type 'sync' to go on: " ok
    [[ "$ok" == "sync" ]] || { echo "Stopped."; exit 1; }
    "${run[@]}" node scripts/test-school.js
    ls -1 test-school-out/*.csv 2>/dev/null | sed 's/^/  Logins: /' || true
    ;;
  reset)
    if [[ " $* " != *" --dry-run "* ]]; then
      read -r -p "Delete EVERY class and person in test school '$name' ($code) in live UMS and add only the logins given? Take a backup first (scripts/backup-now.sh). Type 'reset' to go on: " ok
      [[ "$ok" == "reset" ]] || { echo "Stopped."; exit 1; }
    fi
    "${run[@]}" node scripts/test-school.js --reset "$@"
    ;;
esac
