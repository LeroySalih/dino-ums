#!/usr/bin/env bash
# The last step of a restore (GDPR rule 31): deletes again everyone who was
# deleted after the backup was made, then opens UMS. scripts/restore.sh runs it;
# run it by hand, from any folder, if it stopped part-way. Safe to run again.
set -euo pipefail
cd "$(dirname "$0")/.."
closed() { echo "$1 UMS stays closed. When it is sorted out, run: scripts/delete-again.sh" >&2; exit 1; }

docker compose stop caddy ums >/dev/null 2>&1 || true
docker compose up -d --wait postgres keycloak || closed "Keycloak or the database did not start."
# The backup can be of an older version: first its tables, and what UMS's own login may do with them.
docker compose run --rm -T --no-deps ums-migrate </dev/null || closed "The tables could not be brought up to date; see above."
list="$(docker compose run --rm -T --no-deps --entrypoint sh backup -c 'f=/backups/deleted-people.csv; [ ! -f "$f" ] || cat "$f"' </dev/null)" \
  || closed "The list of deleted people could not be read."
again() { docker compose run --rm -T --no-deps ums node scripts/delete-again.js "$@" <<<"$list"; }
rc=0; again || rc=$?
if [[ $rc -eq 3 ]]; then
  echo "That is a lot of people. If you restored this backup to undo those deletions, type anything else to stop,"
  echo "and take the people who should stay out of deleted-people.csv in the backups folder first."
  ok=""; read -r -p "Type 'delete again' to delete them: " ok || true
  [[ "$ok" == "delete again" ]] || closed "Nobody was deleted."
  rc=0; again --yes || rc=$?
fi
[[ $rc -eq 0 ]] || closed "Deleting them again failed; see above."
# OPEN_SERVICES: only scripts/release-test.sh sets it, to leave Caddy out.
# shellcheck disable=SC2086
docker compose up -d ${OPEN_SERVICES:-}
