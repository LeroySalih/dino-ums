#!/usr/bin/env bash
# An empty UMS must never become the newest backup (found on 30 December 2026 in a rehearsed rebuild: the next rebuild
# from it had 0 people). Postgres and the backup image only, with made-up tables. Run by scripts/release-test.sh.
set -euo pipefail
cd "$(dirname "$0")/../.."
p=ums-empty-backup-test image="${BACKUP_IMAGE:-dino-ums/backup:release-test}"
clean() { docker rm -fv $p-pg $p-new $p-backup >/dev/null 2>&1 || true; docker volume rm $p-b $p-b2 $p-data >/dev/null 2>&1 || true; docker network rm $p >/dev/null 2>&1 || true; rm -rf "${box:-/nonexistent}"; }
trap 'c=$?; [[ $c == 0 ]] || docker logs $p-backup 2>&1 | tail -20 || true; clean; exit $c' EXIT
clean; docker network create $p >/dev/null
fail() { echo "FAILED  $*"; exit 1; }
server() { # name: an empty server, as postgres/init.sh leaves it
  docker run -d --name "$1" --network $p -e POSTGRES_PASSWORD=made-up -e KEYCLOAK_DB_PASSWORD=made-up -e UMS_DB_PASSWORD=made-up -v "$PWD/deploy/postgres/init.sh:/docker-entrypoint-initdb.d/10-init.sh:ro" postgres:16-alpine >/dev/null
  for _ in $(seq 60); do docker exec "$1" pg_isready -q -h 127.0.0.1 && return 0; sleep 1; done; fail "$1 did not start"
}
box() { # pg volume, then docker run's own options and the command
  local pg="$1" vol="$2"; shift 2
  docker run --network $p -e PGHOST="$pg" -e PGUSER=postgres -e PGPASSWORD=made-up -e BACKUP_ALLOW_UNENCRYPTED=yes -e BACKUP_KEEP_DAYS=14 -e BACKUP_SCHEDULE="0 0 1 1 *" -e FIRST_WAIT=1 -v "$vol:/backups" -v $p-data:/ums-data "$@"
}
backup() { box "$pg" "$vol" --rm --entrypoint /usr/local/bin/backup.sh "${@:-$image}" >"$log" 2>&1 </dev/null; }
sql() { docker exec "$pg" psql -X -v ON_ERROR_STOP=1 -U postgres -d "$1" -qtAc "$2"; }
count() { docker run --rm -v "$vol:/b" --entrypoint sh "$image" -c 'ls /b | grep -cE "^20.*Z$" || true'; }
log="$(mktemp)" box="$(mktemp -d)"; pg=$p-pg vol=$p-b
people() { sql ums "delete from person; insert into person select generate_series(1, $1)"; }

server $pg
if backup; then fail "an empty database is backed up"; fi
grep -q "REFUSED: UMS or Keycloak has no tables" "$log" && [[ "$(count)" == 0 ]] || { cat "$log"; fail "an empty database: what it says or leaves"; }
box $pg $vol -d --name $p-backup "$image" >/dev/null
sleep 4; [[ "$(count)" == 0 ]] || fail "the container backs up an empty database as it starts"
sql ums "create table person (i int)"; sleep 3; [[ "$(count)" == 0 ]] || fail "it does so with half of the tables"
sql ums "insert into person select generate_series(1, 30)"; sql keycloak "create table user_entity (i int); insert into user_entity select generate_series(1, 31)"
for _ in $(seq 20); do [[ "$(count)" == 1 ]] && break; sleep 1; done
[[ "$(count)" == 1 ]] || fail "the first backup is not made once there is something in it"
docker rm -fv $p-backup >/dev/null
echo "   an empty server is not backed up; the first backup is made as soon as there is something in it"

people 0; sleep 1
if backup; then fail "0 people where there were 30 is a good backup"; fi
grep -q "REFUSED: UMS has 0 people" "$log" && grep -q "no phone alert sent" "$log" && [[ "$(count)" == 1 ]] || { cat "$log"; fail "0 people: what it says or leaves"; }
docker run --rm -v $vol:/b --entrypoint rm "$image" /b/.last-people   # a backup from before this was kept
if backup; then fail "0 people, with only an older version's backup to compare with"; fi
docker stop $pg >/dev/null; if backup; then fail "a backup without Postgres"; fi; docker start $pg >/dev/null
grep -q "REFUSED: Postgres does not answer" "$log" || { cat "$log"; fail "without Postgres: what it says"; }
for _ in $(seq 60); do docker exec $pg pg_isready -q -h 127.0.0.1 && break; sleep 1; done
people 30; backup || { cat "$log"; fail "people are back"; }; [[ "$(count)" == 2 ]] || fail "the second backup"
if grep -q "LOOK AT THIS" "$log"; then fail "the same number is called smaller"; fi
people 14; sleep 1; backup || { cat "$log"; fail "a much smaller one"; }
grep -q "LOOK AT THIS: people and logins: 14 31, last time 30 31" "$log" && [[ "$(count)" == 3 ]] || { cat "$log"; fail "a much smaller backup is not pointed out"; }
sleep 1; backup || fail "the one after"; if grep -q "LOOK AT THIS" "$log"; then fail "it is pointed out twice"; fi
echo "   an emptied UMS never replaces a good backup, and a much smaller one is pointed out once"

# A rebuilt server, in the order that went wrong: the backup container is on, then the restore. Only the restored backup is there.
people 30; sleep 1; backup; ts="$(docker run --rm -v $vol:/b --entrypoint sh "$image" -c 'ls /b | grep -E "^20.*Z$" | tail -1')"
docker volume create $p-b2 >/dev/null; docker run --rm -v $vol:/b -v $p-b2:/n --entrypoint cp "$image" -a "/b/$ts" /n/
pg=$p-new vol=$p-b2; server $pg
box $pg $vol -d --name $p-backup "$image" >/dev/null; sleep 4
[[ "$(count)" == 1 ]] || fail "a rebuilt server backs up its empty database before the restore"
docker exec $p-backup /usr/local/bin/restore.sh "/backups/$ts" >"$log" 2>&1 || { cat "$log"; fail "the restore"; }
for _ in $(seq 20); do [[ "$(count)" == 2 ]] && break; sleep 1; done
[[ "$(count)" == 2 && "$(docker exec $p-backup cat /backups/.last-people)" == "30 31" ]] || fail "after the restore there is no new backup with everyone in it"
echo "   a rebuilt server makes its first backup after the restore, with everyone in it"

# A backup never holds a half-restored database: it waits, and says so if that takes too long.
docker exec -d $p-backup sh -c '. /usr/local/bin/common.sh; no_backups_now; sleep 12'; sleep 1
if docker exec -e RESTORE_WAIT=0 $p-backup /usr/local/bin/backup.sh >"$log" 2>&1; then fail "a backup during a restore"; fi
grep -q "a restore is running; waiting for it" "$log" && grep -q "REFUSED: a restore is still running" "$log" || { cat "$log"; fail "during a restore: what it says"; }
docker exec $p-backup /usr/local/bin/backup.sh >"$log" 2>&1 || { cat "$log"; fail "a backup does not go on after the restore"; }
[[ "$(grep -c "waiting for it" "$log")" == 1 ]] || { cat "$log"; fail "a wait is not said once"; }

# A restore waits for a backup, but not for ever: then nothing is changed, and UMS opens again.
sql ums "delete from person"
docker exec -d $p-backup sh -c '. /usr/local/bin/common.sh; no_restore_now; sleep 12'; sleep 1
rc=0; docker exec -e BACKUP_WAIT=0 $p-backup /usr/local/bin/restore.sh "/backups/$ts" >"$log" 2>&1 || rc=$?
[[ $rc == 75 && "$(sql ums "select count(*) from person")" == 0 ]] && grep -q "a backup is being made; waiting for it" "$log" && grep -q "STOPPED: .*Nothing was changed" "$log" || { cat "$log"; fail "a restore during a stuck backup: $rc"; }
docker exec $p-backup /usr/local/bin/restore.sh "/backups/$ts" >"$log" 2>&1 || { cat "$log"; fail "the restore does not go on after the backup"; }
[[ "$(sql ums "select count(*) from person")" == 30 && "$(grep -c "waiting for it" "$log")" == 1 ]] || { cat "$log"; fail "the restore after the wait"; }
mkdir -p "$box/bin" "$box/deploy/scripts" "$box/deploy/backups/$ts"; cp deploy/scripts/restore.sh deploy/scripts/lib-key.sh "$box/deploy/scripts/"
cat >"$box/bin/docker" <<'STUB'
#!/bin/sh
echo "$*" >>"$BOX/calls"
case "$*" in
  *"ls /backups"*) exit 1 ;;   # not encrypted
  *" run "*) [ "$READY" = yes ] || exit "$CODE"
    while read -r l && [ "$l" != . ]; do :; done; echo "restore: ready"; read -r l; echo "told $l" >>"$BOX/calls"; [ "$l" = go ] || exit 75; exit "$CODE" ;;
  *" stop "*) exit "${STOP:-0}" ;;
  *" up "*) exit "${UP:-0}" ;;
esac
STUB
printf '#!/bin/sh\necho opened >>"$BOX/calls"\n' >"$box/deploy/scripts/delete-again.sh"; chmod +x "$box/bin/docker" "$box/deploy/scripts/delete-again.sh"
outer() { # what, the code it must end with, what it must have done after asking for the restore; then the stand-in's settings
  local what="$1" want="$2" did="$3" rc=0; shift 3; : >"$box/calls"
  env "$@" BOX="$box" PATH="$box/bin:$PATH" timeout 20 "$box/deploy/scripts/restore.sh" "$ts" <<<restore >"$log" 2>&1 || rc=$?
  [[ $rc == "$want" && "$(sed 1,2d "$box/calls" | cut -d' ' -f1-2 | paste -sd,)" == "$did" ]] || { cat "$log" "$box/calls"; fail "scripts/restore.sh, $what: $rc"; }
}
# The dashboard's tool puts a backup back on any code but 75.
outer "gave up waiting" 75 "" READY=no CODE=75
outer "a wrong key" 1 "" READY=no CODE=1
outer "a restore" 0 "compose stop,told go,opened" READY=yes CODE=0
outer "a restore that fails half way" 1 "compose stop,told go" READY=yes CODE=1
outer "the sites can't be stopped" 75 "compose stop,told no,compose up" READY=yes CODE=0 STOP=1
outer "nor opened again" 75 "compose stop,told no,compose up" READY=yes CODE=0 STOP=1 UP=1

# From "ready" on, while the sites are being stopped, no backup can start; without "go" nothing is changed.
sql ums "delete from person"
docker exec -i $p-backup sh -c '{ echo .; sleep 8; echo go; } | /usr/local/bin/restore.sh ask "$1"' sh "/backups/$ts" >"$log.r" 2>&1 & asked=$!
for _ in $(seq 20); do grep -q "^restore: ready" "$log.r" && break; sleep 0.3; done
if docker exec -e RESTORE_WAIT=0 $p-backup /usr/local/bin/backup.sh >"$log" 2>&1; then fail "a backup starts while the sites are being stopped"; fi
[[ "$(sql ums "select count(*) from person")" == 0 ]] || fail "the restore does not wait for go"
wait $asked || { cat "$log.r"; fail "the restore after go"; }
[[ "$(sql ums "select count(*) from person")" == 30 ]] || fail "the restore after go: the people"
sql ums "delete from person"
for said in "" "no"; do
  rc=0; printf '.\n%s' "${said:+$said
}" | docker exec -i $p-backup /usr/local/bin/restore.sh ask "/backups/$ts" >"$log" 2>&1 || rc=$?
  [[ $rc == 75 && "$(sql ums "select count(*) from person")" == 0 ]] || { cat "$log"; fail "a restore that is not told to go on: $rc"; }
done
rm -f "$log.r"
# The same with an encrypted backup: "ready" only with the right key, and nothing is changed with a wrong one.
docker exec $p-backup sh -ec 'cd /dev/shm; age-keygen -o right 2>/dev/null; age-keygen -o wrong 2>/dev/null; mkdir "/backups/$1"; cd "/backups/$1"
  for f in keycloak.dump ums.dump ums-data.tgz; do age -r "$(age-keygen -y /dev/shm/right)" -o "$f.age" "../$2/$f"; done; sha256sum -- * >SHA256SUMS' sh 20260101T000000Z "$ts" || fail "the test itself: an encrypted backup"
with() { rc=0; docker exec $p-backup sh -c '{ grep ^AGE "/dev/shm/$1"; echo .; echo go; } | /usr/local/bin/restore.sh ask /backups/20260101T000000Z' sh "$1" >"$log" 2>&1 || rc=$?; }
with wrong; [[ $rc != 0 && "$(sql ums "select count(*) from person")" == 0 ]] && ! grep -q "restore: ready" "$log" || { cat "$log"; fail "a restore with the wrong key: $rc"; }
with right; [[ $rc == 0 && "$(sql ums "select count(*) from person")" == 30 ]] || { cat "$log"; fail "a restore with the right key: $rc"; }
[[ -z "$(docker exec $p-backup sh -c 'ls /dev/shm | grep identity')" ]] || fail "a restore leaves the key behind"
echo "   a backup and a restore wait for each other and say so; a stuck backup doesn't hold a restore for ever"
echo "OK  no backup of an empty or half-restored UMS"
