#!/bin/sh
# One backup: /backups/<UTC timestamp>/ with keycloak.dump.age, ums.dump.age
# (pg_dump custom format) and ums-data.tgz.age (context-token signing key),
# each encrypted with age to BACKUP_AGE_RECIPIENTS, plus SHA256SUMS of the
# encrypted files. Nothing unencrypted is written to disk: each dump streams
# straight into age. Refuses to run without a public key unless
# BACKUP_ALLOW_UNENCRYPTED=yes (dry runs only).
set -eu
set -o pipefail
umask 077
. /usr/local/bin/common.sh

# A run that fails, for whatever reason: nothing half-written stays, the old backups still go on time except the
# last good one, and the phone gets an urgent alert, every time until a backup works again.
work="" why=""
failed() {
  code=$?; trap - EXIT; set +e
  [ -z "$work" ] || rm -rf "${work:?}"
  echo "backup: FAILED" >&2
  save_deleted || echo "backup: WARNING: could not update deleted-people.csv" >&2
  prune
  last=$(newest_whole)
  if [ -n "$last" ]; then urgent "${why}The last good backup is $last (UTC). It is kept until a new one works."; else urgent "${why}There is NO good backup on the server."; fi
  exit "$code"
}
trap failed EXIT

recipients=/tmp/backup-recipients
rc=0; write_recipients "$recipients" || rc=$?
if [ "$rc" -eq 2 ]; then
  exit 1
elif [ "$rc" -ne 0 ]; then
  if [ "${BACKUP_ALLOW_UNENCRYPTED:-}" = "yes" ]; then
    echo "backup: WARNING: no BACKUP_AGE_RECIPIENTS; writing an UNENCRYPTED backup (BACKUP_ALLOW_UNENCRYPTED=yes)"
    recipients=""
  else
    echo "backup: REFUSED: set BACKUP_AGE_RECIPIENTS in .env to your backup public key (age1...). See deploy/README.md, Backups." >&2
    exit 1
  fi
fi

seal() {  # seal <file>: stdin -> <file>.age (or <file> when unencrypted)
  if [ -n "$recipients" ]; then age --encrypt -R "$recipients" -o "$1.age"; else cat > "$1"; fi
}

# Never a backup of an empty UMS in place of a real one: it would count as the newest good one, go to the off-server copies, and
# the real ones would leave after 14 days. .last-people is what the last backup held; without it, any backup here had people.
no_restore_now || { why="A restore has been running for an hour. "; echo "backup: REFUSED: a restore is still running" >&2; exit 1; }
pg_isready -q || { why="Postgres does not answer. "; echo "backup: REFUSED: Postgres does not answer" >&2; exit 1; }
now=$(contents) || { why="The database is EMPTY. "; echo "backup: REFUSED: UMS or Keycloak has no tables, so there is nothing to back up. A new or rebuilt server: set it up or restore it first." >&2; exit 1; }
before=$(cat /backups/.last-people 2>/dev/null) || before=""
[ -n "$before" ] || { if [ -n "$(backups)" ]; then before="1 1"; else before="0 0"; fi; }
if [ "${now% *}" -eq 0 ] && [ "${before% *}" -gt 0 ]; then
  why="UMS has NO people any more. "
  echo "backup: REFUSED: UMS has 0 people, and the last backup had some. If that is right: docker compose exec backup sh -c 'echo 0 0 > /backups/.last-people', then again." >&2; exit 1
fi

ts=$(date -u +%Y%m%dT%H%M%SZ)
work="/backups/.partial-$ts"
mkdir -p "$work"
for db in keycloak ums; do
  pg_dump --format=custom --no-owner --dbname="$db" | seal "$work/$db.dump"
done
tar -C /ums-data -cz . | seal "$work/ums-data.tgz"
exec 7>&-   # a restore may go on
(cd "$work" && sha256sum -- * > SHA256SUMS)
whole "$work"
mv "$work" "/backups/$ts"
trap - EXIT
touch /backups/.last-success
echo "$now" > /backups/.last-people
if [ -n "$recipients" ]; then how="encrypted to $(wc -l < "$recipients") key(s)"; else how="UNENCRYPTED"; fi
echo "backup: wrote /backups/$ts ($(du -sh "/backups/$ts" | cut -f1), $how)"

# Much less than last time can be right (a school left). The older backups go on time as always, so the phone is told once.
smaller() { [ "$2" -ge 20 ] && [ $(( $1 * 2 )) -lt "$2" ]; }
if smaller "${now% *}" "${before% *}" || smaller "${now#* }" "${before#* }"; then
  echo "backup: LOOK AT THIS: people and logins: $now, last time $before" >&2
  urgent "People and logins: $now, last time $before. If that is wrong, restore an older backup: they are deleted within 14 days." "UMS backup is MUCH SMALLER" || true
fi

prune   # the ones too old to keep (common.sh)

# Who was deleted, for after a restore (GDPR rule 31). The backup above is fine without it.
save_deleted || echo "backup: WARNING: could not update deleted-people.csv" >&2

# The optional second copy, on another server.
copy_away
