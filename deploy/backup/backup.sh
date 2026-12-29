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

ts=$(date -u +%Y%m%dT%H%M%SZ)
work="/backups/.partial-$ts"
mkdir -p "$work"
trap 'rm -rf "${work:?}"' EXIT
for db in keycloak ums; do
  pg_dump --format=custom --no-owner --dbname="$db" | seal "$work/$db.dump"
done
tar -C /ums-data -cz . | seal "$work/ums-data.tgz"
(cd "$work" && sha256sum -- * > SHA256SUMS)
mv "$work" "/backups/$ts"
trap - EXIT
touch /backups/.last-success
if [ -n "$recipients" ]; then how="encrypted to $(wc -l < "$recipients") key(s)"; else how="UNENCRYPTED"; fi
echo "backup: wrote /backups/$ts ($(du -sh "/backups/$ts" | cut -f1), $how)"

# Retention: no backup gets older than BACKUP_KEEP_DAYS, because deleted data must
# have left every backup by then (GDPR rules 9 and 13). The run that finds one half
# a day short of the limit deletes it: the next run would be too late. (-mtime +14
# would keep it until it is 15 days old.)
keep_minutes=$(( ${BACKUP_KEEP_DAYS:-14} * 1440 - 720 ))
find /backups -mindepth 1 -maxdepth 1 -type d -name '20*Z' -mmin +"$keep_minutes" \
  -exec sh -c 'echo "backup: removing old $1"; rm -rf "${1:?}"' _ {} \;

# Who was deleted, for after a restore (GDPR rule 31). The backup above is fine without it.
save_deleted || echo "backup: WARNING: could not update deleted-people.csv" >&2

# Optional second copy, e.g. user@backup.example.sa:/srv/ums-backups
if [ -n "${BACKUP_RSYNC_TARGET:-}" ]; then
  rsync -a --delete --exclude '.partial-*' \
    -e "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes" \
    /backups/ "$BACKUP_RSYNC_TARGET/" && echo "backup: copied to $BACKUP_RSYNC_TARGET"
fi
