#!/usr/bin/env bash
# The path a live server takes: set up by version 1.0's own files (its compose file, Postgres set-up, code and
# migrations, with UMS's live login), then this commit started over it as the deploy does. UMS must come up at the
# first try, without the backup container. Then a backup of it, restored on a new, empty server.
# Caddy, which carries every site on the server, must stay up meanwhile, also when this UMS doesn't start at all,
# and must show nothing but errors for UMS and sign-in until they are ready (watch-sites.mjs).
#   scripts/release-test/upgrade.sh <an empty or new folder for its files>
# Started by scripts/release-test.sh, which has built the :release-test images and clears the folder afterwards.
# Two compose projects of its own, one per made-up server.
set -euo pipefail
cd "$(dirname "$0")/../.."
root="$PWD"
from=bf8128cf7d10bb060422c7dd7314f16d38caf1ce   # version 1.0, live in the UK since 29 December 2026
work="${1:?a folder for its files}"
mkdir -p "$work/old" "$work/backups"
overlay="$root/deploy/release-test.compose.yml:$work/caddy.yml${UPGRADE_OVERLAY:+:$UPGRADE_OVERLAY}"
old_files="$work/old/deploy/docker-compose.yml:$overlay" new_files="$root/deploy/docker-compose.yml:$overlay"
watcher=ums-release-test-watcher first=ums-release-test-upgrade second=ums-release-test-new-server
export COMPOSE_FILE="$old_files" COMPOSE_PROJECT_NAME="$first" COMPOSE_ENV_FILES="$work/.env" APPS_DB_NETWORK="$first-apps-db"
export BACKUP_DIR="$work/backups" BACKUP_ALLOW_UNENCRYPTED=yes OPEN_SERVICES="caddy ums ums-mcp"
fail() { echo "FAILED  $*"; docker compose logs --tail 40 postgres ums 2>/dev/null || true; exit 1; }
finish() {
  local code=$? p
  docker rm -f "$watcher" >/dev/null 2>&1 || true
  # The backups belong to the container's root: let whoever started the release test clear them.
  COMPOSE_FILE="$new_files" docker compose run --rm -T --no-deps --entrypoint chmod backup -R a+rwX /backups </dev/null >/dev/null 2>&1 || true
  for p in "$first" "$second"; do COMPOSE_FILE="$new_files" APPS_DB_NETWORK="$p-apps-db" docker compose -p "$p" down -v >/dev/null 2>&1 || true; done
  exit $code
}
trap finish EXIT
{ sed -nE 's/.*\$\{([A-Z_]+):\?.*/\1/p' deploy/docker-compose.yml | sort -u | sed 's/$/=made-up/'
  echo AUTH_DOMAIN=auth.release-test.invalid; echo UMS_DOMAIN=ums.release-test.invalid; echo CADDY_GLOBAL_OPTIONS=local_certs; } >"$work/.env"
printf 'services:\n  caddy:\n    ports: !reset []\n' >"$work/caddy.yml"   # nothing published, and certificates of its own

watch() { # longest time without Caddy, or nothing
  docker run -d --name "$watcher" --init --network "${COMPOSE_PROJECT_NAME}_default" -e MAX_DOWN="$1" -v "$root/scripts/release-test/watch-sites.mjs:/watch.mjs:ro" dino-ums/ums:release-test node /watch.mjs >/dev/null
}
watched() { # what
  local code
  # Keycloak counts as healthy a little before it is ready (its health check finds an "UP" in the answer "DOWN").
  for _ in $(seq 180); do docker logs "$watcher" 2>&1 | grep -q "everything is ready" && break; sleep 1; done
  sleep 3; docker stop -t 30 "$watcher" >/dev/null; docker logs "$watcher" 2>&1; code="$(docker inspect -f '{{.State.ExitCode}}' "$watcher")"; docker rm "$watcher" >/dev/null
  [[ "$code" == 0 ]] || fail "$1: what visitors got from Caddy (above)"
  echo "OK  $1: errors only until UMS and sign-in are ready"
}

sql() { docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d ums -qtAc "$1" </dev/null; }
newest="$(ls testbed/ums/migrations | grep '\.sql$' | sort | tail -1)"
made_up=5eed0000-0000-4000-8000-000000000009
# Healthy, on the newest migration, with its live login, and it never had to start twice.
up_to_date() { # what
  # shellcheck disable=SC2086
  docker compose up -d --wait --wait-timeout 600 $OPEN_SERVICES >"$work/up.log" 2>&1 || { cat "$work/up.log"; fail "$1: UMS did not start"; }
  [[ "$(sql "select max(name) from schema_migrations")" == "$newest" ]] || fail "$1: the database is not on $newest"
  [[ "$(docker inspect -f '{{.RestartCount}}' "$(docker compose ps -q ums)")" == 0 ]] || fail "$1: UMS had to start more than once"
  [[ "$(sql "select string_agg(distinct usename, ',') from pg_stat_activity where datname = 'ums' and usename <> 'postgres'")" == ums ]] || fail "the test itself: UMS doesn't use its live login"
  [[ "$(sql "select rolsuper from pg_roles where rolname = 'ums'")" == f ]] || fail "the test itself: that login is not an ordinary one"
  [[ -z "$(docker compose ps -aq backup)" ]] || fail "the test itself: the backup container ran"
  [[ "$(sql "select name from \"group\" where id = '$made_up'")" == "Upgrade test" ]] || fail "$1: the data is not there"
  # The right is that one only: not to pass on, and for no other login.
  [[ "$(sql "select string_agg(p.parname || ' ' || a.grantee::regrole || ' ' || a.privilege_type || ' ' || a.is_grantable, ', ') from pg_parameter_acl p, aclexplode(p.paracl) a where a.grantee <> 10")" == "ums.viewer ums SET false" ]] \
    || fail "$1: the logins have other rights than SET on ums.viewer for UMS's"
  echo "OK  $1: UMS is on $newest at its first start"
}

git cat-file -e "$from^{commit}" 2>/dev/null || git fetch -q --depth 1 origin "$from" || fail "version 1.0's files can't be fetched"
git archive "$from" deploy testbed | tar -x -C "$work/old"
docker compose up -d --wait --wait-timeout 120 postgres >"$work/up.log" 2>&1 || { cat "$work/up.log"; fail "version 1.0's Postgres"; }
docker compose run --rm -T --no-deps -v "$work/old/testbed/ums/src:/app/src:ro" -v "$work/old/testbed/ums/migrations:/app/migrations:ro" ums node src/migrate.js </dev/null >"$work/old.log" 2>&1 \
  || { cat "$work/old.log"; fail "version 1.0's migrations"; }
sql "insert into \"group\" (id, kind, name, country_code) values ('$made_up', 'school', 'Upgrade test', 'GB')"
[[ "$(sql "select has_parameter_privilege('ums', 'ums.viewer', 'set')")" == f ]] || fail "the test itself: version 1.0 gave that right already"
echo "OK  version 1.0's server, on $(sql "select max(name) from schema_migrations")"

docker compose up -d --no-deps caddy >"$work/up.log" 2>&1 || { cat "$work/up.log"; fail "version 1.0's Caddy"; }
old_caddy="$(docker compose ps -q caddy)"
watch 15

export COMPOSE_FILE="$new_files"
# First a UMS that stops at start: the deploy fails, but Caddy is the new one and answers, and so does sign-in.
# shellcheck disable=SC2086
if UMS_FIELD_KEYS=broken docker compose up -d $OPEN_SERVICES >"$work/up.log" 2>&1; then fail "the test itself: UMS started with a broken setting"; fi
caddy="$(docker compose ps -q --status running caddy)"
[[ -n "$caddy" ]] || { cat "$work/up.log"; fail "with a UMS that doesn't start Caddy stays down, and every site on the server with it"; }
[[ "$caddy" != "$old_caddy" ]] || fail "the test itself: the update did not replace Caddy"
echo "OK  the upgrade with a UMS that doesn't start: Caddy is up"
up_to_date "the upgrade"
[[ "$(docker compose ps -q caddy)" == "$caddy" ]] || fail "starting UMS again replaced Caddy as well"
watched "the upgrade"

docker compose run --rm -T --no-deps --entrypoint /usr/local/bin/backup.sh backup </dev/null >"$work/backup.log" 2>&1 || { cat "$work/backup.log"; fail "the backup"; }
ts="$(ls "$work/backups" | grep -E '^20.*Z$' | tail -1)"
docker compose stop >/dev/null 2>&1
# As deploy/uk/restore-server.sh does on a new server: Postgres first, then UMS's own restore.
export COMPOSE_PROJECT_NAME="$second" APPS_DB_NETWORK="$second-apps-db"
docker compose up -d --wait --wait-timeout 300 postgres >"$work/up.log" 2>&1 || { cat "$work/up.log"; fail "a new server's Postgres"; }
watch ""
deploy/scripts/restore.sh "$ts" <<<restore >"$work/restore.log" 2>&1 || { cat "$work/restore.log"; fail "the restore on a new server"; }
up_to_date "a restore on a new server"
watched "a restore on a new server"
