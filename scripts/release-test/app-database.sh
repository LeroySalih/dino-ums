#!/usr/bin/env bash
# An app's own database on a throwaway Postgres, as on the preview (deploy/preview/app-database.sh) and as on a live server
# (deploy/scripts/app-database.sh), each with its own compose file, its postgres only: run twice, wiped and
# put back, and every login tried from a container on apps-db, as an app's server would be. Run by
# scripts/release-test.sh; needs only Docker. Its own compose project, and its network is its own.
#   scripts/release-test/app-database.sh [preview|live]    without a word: both
set -euo pipefail
cd "$(dirname "$0")/../.."
if [[ $# -eq 0 ]]; then for m in preview live; do bash scripts/release-test/app-database.sh $m || exit 1; done; exit 0; fi
mode="$1"; echo "   -- $mode"
work="$(mktemp -d)"; export PREVIEW_PROJECT=ums-appdb-test PREVIEW_ENV_FILE="$work/env" APP_DATABASES_DIR="$work/saved" APPS_CONF="$work/apps.conf"
net=ums-appdb-test-net
# The network's name is fixed on a real preview; here it gets another, so it can't meet a real one.
cat >"$work/net.yml" <<EOF
networks: { apps-db: { name: $net } }
EOF
export COMPOSE_PROJECT_NAME="$PREVIEW_PROJECT"
if [[ $mode == live ]]; then
  dc() { docker compose -p "$PREVIEW_PROJECT" --env-file "$work/env" -f deploy/docker-compose.yml "$@"; }
else dc() { docker compose -p "$PREVIEW_PROJECT" --env-file "$work/env" -f deploy/preview.compose.yml -f "$work/net.yml" "$@"; }; fi
cleanup() { local c=$?; docker rm -f ums-appdb-test-client >/dev/null 2>&1 || true; dc down -v >/dev/null 2>&1 || true; docker network rm "$net" >/dev/null 2>&1 || true; exit $c; }
trap cleanup EXIT
fail() { echo "FAILED  $*"; exit 1; }
rnd() { LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 40 || true; }
for v in URL DB_PASSWORD UMS_DB_PASSWORD KC_ADMIN_PASSWORD UMS_BACKEND_SECRET DINO_SECRET MCP_SECRET SIGNUP_SECRET; do echo "PREVIEW_$v=$(rnd)"; done >"$work/env"
printf 'maths-ranger mr_pupil mr_teacher mr_parent jobs:mr_jobs\nother-app oa_pupil\n' >"$APPS_CONF"
if [[ $mode == live ]]; then   # UMS's own compose file makes the network
  sed -nE 's/.*\$\{([A-Z_]+):\?.*/\1/p' deploy/docker-compose.yml | sort -u | sed 's/$/=made-up/' >>"$work/env"
  echo "APPS_DB_NETWORK=$net" >>"$work/env"; export COMPOSE_ENV_FILES="$work/env"
else docker network inspect "$net" >/dev/null 2>&1 || docker network create --internal "$net" >/dev/null; fi
docker network inspect dino-app >/dev/null 2>&1 || docker network create dino-app >/dev/null
docker rm -f ums-appdb-test-client >/dev/null 2>&1 || true
dc up -d --wait postgres >/dev/null 2>&1 || { dc logs postgres; fail "Postgres did not start"; }
client() { docker rm -f ums-appdb-test-client >/dev/null 2>&1 || true; docker run -d --name ums-appdb-test-client --network "$net" --entrypoint sleep postgres:16-alpine 900 >/dev/null; }
client
[[ "$(docker network inspect -f '{{.Internal}}' "$net")" == true ]] || fail "apps-db has a way out to the internet"
[[ -z "$(docker port "$(dc ps -q postgres)")" ]] || fail "Postgres has a port on the host"

owner="$(rnd)" app="$(rnd)" jobs="$(rnd)" o2="$(rnd)" a2="$(rnd)"
script=deploy/preview/app-database.sh; [[ $mode == preview ]] || script=deploy/scripts/app-database.sh
for run in 1 2; do
  printf 'owner=%s\napp=%s\njobs=%s\n' "$owner" "$app" "$jobs" | $script maths-ranger >>"$work/log" 2>&1 || { cat "$work/log"; fail "run $run"; }
done
printf 'owner=%s\napp=%s\n' "$o2" "$a2" | $script other-app >>"$work/log" 2>&1 || { cat "$work/log"; fail "an app without jobs"; }
refused() { if "$@" >>"$work/log" 2>&1; then fail "accepted: $what"; fi; }
what="no jobs password" refused $script maths-ranger < <(printf 'owner=%s\napp=%s\n' "$owner" "$app")
what="a jobs password for an app without jobs" refused $script other-app < <(printf 'owner=%s\napp=%s\njobs=%s\n' "$o2" "$a2" "$jobs")
what="a short password" refused $script other-app < <(printf 'owner=short\napp=%s\n' "$a2")
what="an app that is not listed" refused $script ums < <(printf 'owner=%s\napp=%s\n' "$o2" "$a2")

admin() { dc exec -T postgres psql -X -v ON_ERROR_STOP=1 -U postgres -d "${2:-postgres}" -qtAc "$1" </dev/null; }
as() { # login password database sql: over apps-db, as an app's server
  docker exec -e PGPASSWORD="$2" -e PGCONNECT_TIMEOUT=5 ums-appdb-test-client psql -X -v ON_ERROR_STOP=1 -h ums-postgres -U "$1" -d "$3" -qtAc "$4" 2>&1
}
is() { local want="$1" what="$2" got; shift 2; got="$("$@")" || true; [[ "$got" == $want ]] || fail "$what: got '$got'"; echo "   ok  $what"; }
checks() {
  as maths_ranger_owner "$owner" maths_ranger "create table work (id int, pupil text); insert into work select g, 'p' || g from generate_series(1, 100) g;
    alter table work enable row level security; alter table work force row level security;
    create policy own on work to mr_pupil using (pupil = nullif(current_setting('app.person', true), ''));
    create policy jobs on work to mr_jobs using (true);
    grant select, insert on work to mr_pupil; grant select, delete on work to mr_jobs;" >/dev/null || fail "the owner can't make tables"
  is 0 "the owner sees no rows once row level security is forced" as maths_ranger_owner "$owner" maths_ranger "select count(*) from work"
  is "*permission denied*" "the everyday login has no rights before it switches role" as maths_ranger_app "$app" maths_ranger "select count(*) from work"
  is 0 "a pupil role with nobody set sees nothing" as maths_ranger_app "$app" maths_ranger "set role mr_pupil; select count(*) from work"
  is 1 "a pupil role sees that pupil's row only" as maths_ranger_app "$app" maths_ranger "set role mr_pupil; set app.person = 'p7'; select count(*) from work"
  for r in mr_jobs maths_ranger_owner maths_ranger_backup maths_ranger_jobs pg_read_all_data postgres; do
    is "*permission denied to set role*" "the everyday login can't switch to $r" as maths_ranger_app "$app" maths_ranger "set role $r"
    [[ $r == maths_ranger_owner ]] || is "*permission denied to set role*" "the owner can't switch to $r" as maths_ranger_owner "$owner" maths_ranger "set role $r"
  done
  is "*must be owner*" "the everyday login can't switch row level security off" as maths_ranger_app "$app" maths_ranger "alter table work disable row level security"
  is "*permission denied*" "the owner can't give itself BYPASSRLS" as maths_ranger_owner "$owner" maths_ranger "alter role maths_ranger_owner bypassrls"
  is 100 "the jobs login does the jobs role's work without switching" as maths_ranger_jobs "$jobs" maths_ranger "select count(*) from work"
  for l in "maths_ranger_owner $owner" "maths_ranger_app $app" "maths_ranger_jobs $jobs"; do for d in ums keycloak dino postgres template1 other_app; do
    is "*pg_hba.conf rejects connection*" "${l% *} can't open $d" as $l "$d" "select 1"
  done; done
  is "*password authentication failed*" "a wrong password is refused" as maths_ranger_app wrong maths_ranger "select 1"
  for pw in "" x "$app"; do is "*pg_hba.conf rejects connection*" "the backup login is refused over the network" as maths_ranger_backup "$pw" maths_ranger "select 1"; done
  inner() { dc exec -T postgres psql -X -v ON_ERROR_STOP=1 -h "$1" -U maths_ranger_backup -d "$2" -qtAc "$3" </dev/null 2>&1; }
  is 100 "the backup login, inside the container, sees every row" inner /var/run/postgresql maths_ranger "select count(*) from work"
  is "*permission denied*" "it can't write, even with its read-only setting off" inner /var/run/postgresql maths_ranger "commit; begin read write; delete from work"
  for d in ums keycloak dino postgres other_app; do is "*pg_hba.conf rejects connection*" "it can't open $d" inner /var/run/postgresql "$d" "select 1"; done
  is "*pg_hba.conf rejects connection*" "nor its own database over the container's own network" inner 127.0.0.1 maths_ranger "select 1"
  is f "even without those rules it may not open ums" admin "select has_database_privilege('maths_ranger_backup', 'ums', 'connect')"
  is 100 "pg_dump as the backup login gets every row" bash -c "$(declare -f dc); work='$work'; dc exec -T postgres pg_dump -U maths_ranger_backup -d maths_ranger -a -t work </dev/null | grep -c '	p'"
  is "" "only the backup logins skip row level security" admin "select rolname from pg_roles where (rolbypassrls or rolsuper) and rolname <> 'postgres' and rolname not like '%\_backup'"
  is 3/10/3/2 "connections: 3 owner, 10 everyday, 3 jobs, 2 backup" admin "select string_agg(rolconnlimit::text, '/' order by array_position(array['owner','app','jobs','backup'], substr(rolname, 14))) from pg_roles where rolname like 'maths\_ranger\_%'"
}
checks
# As after scripts/preview.sh --reset: the database's volume is gone, and the same passwords work again.
# On a live server: a rebuilt one, with the passwords from the app's own .env again.
docker rm -f ums-appdb-test-client >/dev/null; dc down -v >/dev/null 2>&1; dc up -d --wait postgres >/dev/null 2>&1; client
is "*authentication failed*" "after a reset the logins are gone" as maths_ranger_app "$app" maths_ranger "select 1"
if [[ $mode == preview ]]; then
  $script --again >>"$work/log" 2>&1 || { cat "$work/log"; fail "--again"; }
  $script --again >>"$work/log" 2>&1 || fail "--again, a second time"
  [[ "$($script --after-reset | tail -n +2 | xargs)" == "maths-ranger other-app" ]] || fail "a reset does not name the apps to redeploy"
else
  printf 'owner=%s\napp=%s\njobs=%s\n' "$owner" "$app" "$jobs" | $script maths-ranger >>"$work/log" 2>&1 || { cat "$work/log"; fail "after a rebuild"; }
  printf 'owner=%s\napp=%s\n' "$o2" "$a2" | $script other-app >>"$work/log" 2>&1 || fail "the second app after a rebuild"
fi
checks >/dev/null; as other_app_app "$a2" other_app "select 1" >/dev/null || fail "the second app's login is not back"
echo "   ok  all of it again after a reset, with the same passwords"
# The app's .env was lost: new passwords for the logins that are there already. The data stays, the old ones stop working.
n1="$(rnd)" n2="$(rnd)" n3="$(rnd)"
printf 'owner=%s\napp=%s\njobs=%s\n' "$n1" "$n2" "$n3" | $script maths-ranger >>"$work/log" 2>&1 || { cat "$work/log"; fail "new passwords"; }
for l in "owner $owner $n1" "app $app $n2" "jobs $jobs $n3"; do set -- $l
  is "*password authentication failed*" "new passwords: the old one of maths_ranger_$1 stops working" as "maths_ranger_$1" "$2" maths_ranger "select 1"
  is 1 "and the new one works" as "maths_ranger_$1" "$3" maths_ranger "select 1"
done
is 100 "and every row is still there" as maths_ranger_jobs "$n3" maths_ranger "select count(*) from work"
as other_app_app "$a2" other_app "select 1" >/dev/null || fail "another app's login changed too"
# Nothing a person typed or a table holds reaches Postgres's log, whatever fails: a parameter, a duplicate key, a failing row, a copied one.
cat >"$work/fail.sql" <<'SQL'
create table if not exists leak (id int primary key, email text unique, n int check (n < 100));
insert into leak values ($1, $2, 1) on conflict do nothing \bind 1 'VALUE-key' \g
insert into leak values ($1, $2, 1) \bind 2 'VALUE-key' \g
insert into leak values ($1, $2, $3) \bind 3 'VALUE-row' 500 \g
insert into leak values (4, 'VALUE-typed', 500);
copy leak from stdin;
5	VALUE-copied	500
\.
set log_parameter_max_length_on_error = -1;
select 1 / ($1::int - 1), $2::text \bind 1 'VALUE-parameter' \g
set debug_print_parse = on;
select 'VALUE-debug';
SQL
failing() { docker exec -i -e PGPASSWORD="$2" ums-appdb-test-client psql -X -h ums-postgres -U "$1" -d "$3" -qtA; }
{ cat "$work/fail.sql"; echo "select \$1::int \\bind 'VALUE-cast' \\g"; } | failing maths_ranger_owner "$n1" maths_ranger >"$work/app-errors" 2>&1 || true
dc exec -T postgres psql -X -U postgres -d ums -qtA <"$work/fail.sql" >"$work/ums-errors" 2>&1 || true
for f in app-errors ums-errors; do for v in 'Key (email)=(VALUE-key)' '(3, VALUE-row, 500)' 'division by zero'; do grep -qF "$v" "$work/$f" || fail "the test itself: the client was not told '$v' ($f)"; done; done
grep -q VALUE-cast "$work/app-errors" || fail "the test itself: no failed cast"
for set in "log_statement = 'all'" "log_min_duration_statement = 0" "log_parameter_max_length = -1" "log_error_verbosity = 'default'" "log_min_error_statement = 'error'" "log_min_messages = 'error'"; do
  is "*permission denied*" "an app's owner can't set $set" as maths_ranger_owner "$n1" maths_ranger "set $set"
  is "*permission denied*" "nor for its next connections" as maths_ranger_owner "$n1" maths_ranger "alter role maths_ranger_owner set $set"
done
as maths_ranger_owner "$n1" maths_ranger "alter role maths_ranger_owner reset log_min_messages" >/dev/null || true
as maths_ranger_owner "$n1" maths_ranger "alter role maths_ranger_owner reset all" >/dev/null || true
is log "nor take away what is set for it" as maths_ranger_owner "$n1" maths_ranger "show log_min_messages"
is "duplicate key*" "Postgres's own login's errors are still logged, without values" bash -c "$(declare -f dc); work='$work'; dc logs postgres 2>&1 | grep -oE 'duplicate key value violates.*' | tail -1"
if [[ $mode == live ]]; then   # the preview's UMS and Keycloak use Postgres's own login
  quiet() { local l; for l in ums keycloak; do dc exec -T postgres psql -X -U "$l" -d "$l" -qtAc "show log_min_messages" </dev/null; done | xargs; }
  is "log log" "a new server keeps UMS's and Keycloak's failed queries out of the log" quiet
  # A server from before: its Postgres was set up without that, so the backup container does it as it starts.
  admin "alter role ums reset all; alter role keycloak reset all"
  is "warning warning" "the test itself: as on a server from before" quiet
  mkdir "$work/bin"; for f in prune.sh backup.sh crond; do printf '#!/bin/sh\n' >"$work/bin/$f"; done; echo 'write_recipients() { return 1; }' >"$work/bin/common.sh"
  cp deploy/backup/entrypoint.sh "$work/bin/"; chmod -R a+rx "$work" "$work/bin"
  for run in 1 2; do
    docker run --rm --network "$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{println $k}}{{end}}' "$(dc ps -q postgres)" | grep _default)" \
      -e PGHOST=postgres -e PGUSER=postgres -e PGPASSWORD=made-up -e BACKUP_SCHEDULE='30 2 * * *' -e BACKUP_KEEP_DAYS=14 -e BACKUP_RSYNC_TARGET= \
      -v "$work/bin:/usr/local/sbin:ro" -v "$work/bin/common.sh:/usr/local/bin/common.sh:ro" -v "$work/bin/prune.sh:/usr/local/bin/prune.sh:ro" -v "$work/bin/backup.sh:/usr/local/bin/backup.sh:ro" \
      --entrypoint sh postgres:16-alpine /usr/local/sbin/entrypoint.sh >"$work/entrypoint" 2>&1 </dev/null || { cat "$work/entrypoint"; fail "the backup container's start"; }
    ! grep WARNING "$work/entrypoint" || fail "the backup container could not set it"
    is "log log" "and it gets it when the backup container starts (run $run)" quiet
  done
  is "*duplicate key*" "the test itself: UMS is told of its duplicate key" bash -c "$(declare -f dc); mode=live work='$work'; printf '%s\n' 'create table leak2 (e text unique);' \"insert into leak2 values ('VALUE-ums');\" \"insert into leak2 values ('VALUE-ums');\" \"select 'VALUE-ums'::int;\" | dc exec -T postgres psql -X -U ums -d ums -qtA 2>&1"
fi
logs="$(dc logs postgres 2>&1)"
if grep -E 'leak2|VALUE-ums' <<<"$logs"; then fail "UMS's failed query is in Postgres's log"; fi
if grep -F VALUE- <<<"$logs"; then fail "a value is in Postgres's log"; fi
echo "   ok  no value from a failed statement is in Postgres's log"
for p in "$owner" "$app" "$jobs" "$o2" "$a2" "$n1" "$n2" "$n3" SCRAM-SHA; do
  if grep -qF -- "$p" "$work/log" || grep -qF -- "$p" <<<"$logs"; then fail "a password is in a log"; fi
  [[ "$p" == SCRAM* ]] || ! grep -rqsF -- "$p" "$work/saved" || fail "a password is saved as it is"
done
if [[ $mode == live ]]; then [[ ! -e "$work/saved" ]] || fail "live keeps something about the passwords"
else [[ "$(stat -c %a "$work/saved/maths-ranger")" == 600 ]] || fail "the saved logins can be read by others"; fi
# The apps as they are listed for real (deploy/postgres/apps.conf), beside each other on this one server.
listed() { ( unset APPS_CONF; "$@" ); }
for a in maths-ranger reading-ranger; do
  printf 'owner=%s\napp=%s\njobs=%s\n' "$n1" "$n2" "$n3" | listed $script $a >>"$work/log" 2>&1 || { cat "$work/log"; fail "$a as it is listed"; }
done
for r in rr_visitor rr_pupil rr_teacher rr_parent; do is $r "Reading Ranger's everyday login can switch to $r" as reading_ranger_app "$n2" reading_ranger "set role $r; select current_user"; done
for r in rr_jobs reading_ranger_owner reading_ranger_backup mr_pupil mr_jobs; do is "*permission denied to set role*" "but not to $r" as reading_ranger_app "$n2" reading_ranger "set role $r"; done
is "*permission denied to set role*" "nor Maths Ranger's to Reading Ranger's" as maths_ranger_app "$n2" maths_ranger "set role rr_pupil"
is t "Reading Ranger's jobs login counts as rr_jobs" as reading_ranger_jobs "$n3" reading_ranger "select pg_has_role('rr_jobs', 'usage')"
for l in "owner $n1" "app $n2" "jobs $n3"; do set -- $l; for d in "reading_ranger maths_ranger" "maths_ranger reading_ranger" "reading_ranger ums"; do set -- $1 $2 $d
  is "*pg_hba.conf rejects connection*" "$3's $1 login can't open $4" as "$3_$1" "$2" "$4" "select 1"; done; done
is 100 "Maths Ranger's rows are all still there" as maths_ranger_jobs "$n3" maths_ranger "select count(*) from work"
printf 'a x_r\nb x_r\n' >"$APPS_CONF"
if printf 'owner=%s\napp=%s\n' "$o2" "$a2" | $script a >>"$work/log" 2>&1; then fail "two apps may share a role"; fi
grep -q "names the same role twice" "$work/log" || fail "two apps may not share a role, but it doesn't say so"
echo "OK  $mode: an app's own database, logins and roles"
