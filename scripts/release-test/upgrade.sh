#!/usr/bin/env bash
# The path a live server takes: set up by version 1.0's own files (its compose file, Postgres set-up, code and
# migrations, with UMS's live login), then this commit started over it as the deploy does. UMS must come up at the
# first try, without the backup container. Then back to version 1.0 and forward again, and a new, empty server with a
# backup of each version. Each time UMS must have the rows only: another login owns the tables (design rule 39).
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
  echo UMS_DB_PASSWORD=made-up-owner; echo POSTGRES_PASSWORD=made-up-postgres
  echo AUTH_DOMAIN=auth.release-test.invalid; echo UMS_DOMAIN=ums.release-test.invalid; echo CADDY_GLOBAL_OPTIONS=local_certs; } >"$work/.env"
printf 'services:\n  caddy:\n    ports: !reset []\n' >"$work/caddy.yml"   # nothing published, and certificates of its own

watch() { # longest time without Caddy, or nothing; "still" if every page must be there all the time
  docker run -d --name "$watcher" --init --network "${COMPOSE_PROJECT_NAME}_default" -e MAX_DOWN="$1" -e STILL="${2:-}" -v "$root/scripts/release-test/watch-sites.mjs:/watch.mjs:ro" dino-ums/ums:release-test node /watch.mjs >/dev/null
}
watched() { # what, and what visitors got
  local code
  # Keycloak counts as healthy a little before it is ready (its health check finds an "UP" in the answer "DOWN").
  for _ in $(seq 180); do docker logs "$watcher" 2>&1 | grep -q "everything is ready" && break; sleep 1; done
  sleep 3; docker stop -t 30 "$watcher" >/dev/null; docker logs "$watcher" 2>&1; code="$(docker inspect -f '{{.State.ExitCode}}' "$watcher")"; docker rm "$watcher" >/dev/null
  [[ "$code" == 0 ]] || fail "$1: what visitors got from Caddy (above)"
  echo "OK  $1: ${2:-errors only until UMS and sign-in are ready}"
}

sql() { docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d ums -qtAc "$1" </dev/null; }
newest="$(ls testbed/ums/migrations | grep '\.sql$' | sort | tail -1)"
made_up=5eed0000-0000-4000-8000-000000000009
# From inside UMS's container, with all that it has there: rows yes, tables no.
rows_only() { # what
  local cid
  cid="$(docker compose ps -q ums)"
  if docker inspect -f '{{json .Config.Env}}' "$cid" | grep -qE 'made-up-(owner|postgres)'; then fail "$1: UMS has the password of a login that may change tables"; fi
  docker compose exec -T ums node --input-type=module - >"$work/rows.log" 2>&1 <<'JS' || { cat "$work/rows.log"; fail "$1: UMS's own login"; }
const { pool } = await import("/app/src/db.js");
const got = async (sql) => {
  const c = await pool.connect();
  try { await c.query("begin"); return (await c.query(sql)).rows ?? true; } catch (e) { return e.code; } finally { await c.query("rollback"); c.release(); }
};
let bad = 0;
const say = (sql, what) => { bad++; console.log(`${what}: ${sql}`); };
for (const sql of ["insert into audit_log (action, outcome) values ('class.create','ok')", 'update "group" set name = name', "delete from class_member", "select 1 from schema_migrations"]) {
  const r = await got(sql); if (!Array.isArray(r)) say(sql, `refused (${r})`);
}
const { rows: tables } = await pool.query("select c.oid::regclass::text as t, relkind from pg_class c where relnamespace = 'public'::regnamespace and relkind in ('r','p') and not exists (select from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')");
if (tables.length < 40) say("the list of tables", "too short");
const tries = tables.flatMap(({ t }) => [`alter table ${t} add column made_up int`, `drop table ${t} cascade`, `truncate ${t} cascade`, `alter table ${t} disable trigger user`, `alter table ${t} disable row level security`, `alter table ${t} no force row level security`]);
tries.push("create table made_up (i int)", "create temp table made_up (i int)", "create schema made_up", "create role made_up", "alter role ums_app superuser", "alter role ums_app bypassrls", "alter role ums_app createrole",
  "set role ums", "set role keycloak", "set role postgres", "insert into schema_migrations (name) values ('made up')", "update schema_migrations set name = name", "delete from schema_migrations",
  "select setval(pg_get_serial_sequence('audit_log', 'id'), 1)");
for (const sql of tries) { const r = await got(sql); if (r !== "42501") say(sql, `not refused (${JSON.stringify(r)})`); }
// Nothing lifts it above the row rules (testbed/ums/test/parent-links-rls.test.js tests those with this login).
const { rows: [me] } = await pool.query("select rolsuper or rolbypassrls as free from pg_roles where rolname = current_user");
if (me.free) say("current_user", "above the row rules");
console.log(`${tables.length} tables, ${tries.length} changes tried`);
process.exit(bad ? 1 : 0);
JS
  echo "OK  $1: UMS can change rows, not tables ($(tail -1 "$work/rows.log"))"
}
# Healthy, on the newest migration, with its own login, and it never had to start twice.
up_to_date() { # what
  # shellcheck disable=SC2086
  docker compose up -d --wait --wait-timeout 600 $OPEN_SERVICES >"$work/up.log" 2>&1 || { cat "$work/up.log"; fail "$1: UMS did not start"; }
  [[ "$(sql "select max(name) from schema_migrations")" == "$newest" ]] || fail "$1: the database is not on $newest"
  [[ "$(docker inspect -f '{{.RestartCount}}' "$(docker compose ps -q ums)")" == 0 ]] || fail "$1: UMS had to start more than once"
  [[ "$(sql "select string_agg(distinct usename, ',') from pg_stat_activity where datname = 'ums' and usename <> 'postgres'")" == ums_app ]] || fail "$1: UMS doesn't use its own login"
  [[ "$(sql "select rolsuper from pg_roles where rolname = 'ums'")" == f ]] || fail "the test itself: the owner's login is not an ordinary one"
  rows_only "$1"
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

backup() { docker compose run --rm -T --no-deps --entrypoint /usr/local/bin/backup.sh backup </dev/null >"$work/backup.log" 2>&1 || { cat "$work/backup.log"; fail "the backup"; }; }
newest_backup() { ls "$work/backups" | grep -E '^20.*Z$' | tail -1; }
docker compose up -d --wait --wait-timeout 300 keycloak >"$work/up.log" 2>&1 || { cat "$work/up.log"; fail "version 1.0's Keycloak"; }
# Its health check says "healthy" before its tables are there, and a backup without them is refused.
for _ in $(seq 100); do
  [[ "$(docker compose exec -T postgres psql -X -U postgres -d keycloak -tAc "select count(*) > 0 from user_entity" </dev/null 2>/dev/null)" == t ]] && break; sleep 3
done
backup; ts_old="$(newest_backup)"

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

# Back to version 1.0, with its own code and settings, on the changed database; then forward again.
printf 'services:\n  ums:\n    volumes: ["%s/old/testbed/ums/src:/app/src:ro", "%s/old/testbed/ums/migrations:/app/migrations:ro"]\n' "$work" "$work" >"$work/old-code.yml"
export COMPOSE_FILE="$old_files:$work/old-code.yml"
# shellcheck disable=SC2086
docker compose up -d --wait --wait-timeout 600 $OPEN_SERVICES >"$work/up.log" 2>&1 || { cat "$work/up.log"; fail "back to version 1.0"; }
[[ "$(sql "select string_agg(distinct usename, ',') from pg_stat_activity where datname = 'ums' and usename <> 'postgres'")" == ums ]] || fail "back to version 1.0: that is not its login"
echo "OK  back to version 1.0, with the login it had"
export COMPOSE_FILE="$new_files"
up_to_date "forward again"

backup; ts="$(newest_backup)"
[[ "$ts" != "$ts_old" ]] || fail "the test itself: one backup only"
docker compose stop >/dev/null 2>&1
# As deploy/uk/restore-server.sh does on a new server: Postgres first, then UMS's own restore.
export COMPOSE_PROJECT_NAME="$second" APPS_DB_NETWORK="$second-apps-db"
docker compose up -d --wait --wait-timeout 300 postgres >"$work/up.log" 2>&1 || { cat "$work/up.log"; fail "a new server's Postgres"; }
watch ""
deploy/scripts/restore.sh "$ts" <<<restore >"$work/restore.log" 2>&1 || { cat "$work/restore.log"; fail "the restore on a new server"; }
up_to_date "a restore on a new server"
watched "a restore on a new server"
deploy/scripts/restore.sh "$ts_old" <<<restore >"$work/restore.log" 2>&1 || { cat "$work/restore.log"; fail "the restore of version 1.0's backup"; }
up_to_date "a restore of version 1.0's backup"

# By hand on a server that is still there, with one of the two databases empty: the dashboard's own restore can't do that.
for db in ums keycloak; do
  docker compose exec -T postgres psql -X -v ON_ERROR_STOP=1 -U postgres -d $db -qc "drop schema public cascade" -c "create schema public" </dev/null >"$work/empty.log" 2>&1 || { cat "$work/empty.log"; fail "the test itself: emptying $db"; }
  if docker compose run --rm -T --no-deps --entrypoint /usr/local/bin/backup.sh backup </dev/null >"$work/backup.log" 2>&1; then fail "an empty $db is backed up"; fi
  deploy/scripts/restore.sh "$ts" <<<restore >"$work/restore.log" 2>&1 || { cat "$work/restore.log"; fail "the restore over an empty $db"; }
  up_to_date "a restore over an empty $db"
  [[ "$(docker compose exec -T postgres psql -X -U postgres -d keycloak -tAc "select count(*) > 0 from user_entity" </dev/null)" == t ]] || fail "after the restore over an empty $db Keycloak has no logins"
done

# A backup that is stuck: the whole of scripts/restore.sh ends with 75, which the dashboard's tool reads, and UMS is open as it was.
sql "update \"group\" set name = 'After the backup' where id = '$made_up'"
printf 'services:\n  backup:\n    environment: {BACKUP_WAIT: "3"}\n' >"$work/wait.yml"
holder="$(docker compose run -d --no-deps --entrypoint sh backup -c '. /usr/local/bin/common.sh; no_restore_now; sleep 600' 2>/dev/null)"
sleep 3
since() { docker inspect -f '{{.State.StartedAt}} {{.State.Running}}' $(docker compose ps -q caddy ums keycloak); }
before="$(since)"
watch 1 still
rc=0; COMPOSE_FILE="$COMPOSE_FILE:$work/wait.yml" deploy/scripts/restore.sh "$ts" <<<restore >"$work/restore.log" 2>&1 || rc=$?
docker rm -f "$holder" >/dev/null
[[ $rc == 75 ]] && grep -q "restore: STOPPED: .*Nothing was changed" "$work/restore.log" || { cat "$work/restore.log"; fail "a restore behind a stuck backup ends with $rc, not 75"; }
[[ "$(sql "select name from \"group\" where id = '$made_up'")" == "After the backup" ]] || fail "a restore that gave up changed the data"
[[ "$(since)" == "$before" ]] || { echo "$before"; since; fail "a restore that gave up stopped Caddy, UMS or Keycloak"; }
watched "a restore behind a stuck backup" "every page, all the time"
echo "OK  a restore behind a stuck backup: exit code 75, nothing changed, nothing stopped"
