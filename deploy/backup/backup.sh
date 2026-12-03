#!/bin/sh
# One backup: /backups/<UTC timestamp>/ with keycloak.dump, ums.dump (pg_dump
# custom format), ums-data.tgz (context-token signing key) and SHA256SUMS.
set -eu
umask 077
ts=$(date -u +%Y%m%dT%H%M%SZ)
work="/backups/.partial-$ts"
mkdir -p "$work"
trap 'rm -rf "$work"' EXIT
for db in keycloak ums; do
  pg_dump --format=custom --no-owner --dbname="$db" --file="$work/$db.dump"
done
tar -C /ums-data -czf "$work/ums-data.tgz" .
(cd "$work" && sha256sum keycloak.dump ums.dump ums-data.tgz > SHA256SUMS)
mv "$work" "/backups/$ts"
trap - EXIT
touch /backups/.last-success
echo "backup: wrote /backups/$ts ($(du -sh "/backups/$ts" | cut -f1))"

# Retention: delete backups older than BACKUP_KEEP_DAYS.
find /backups -mindepth 1 -maxdepth 1 -type d -name '20*Z' -mtime +"${BACKUP_KEEP_DAYS:-14}" \
  -exec sh -c 'echo "backup: removing old $1"; rm -rf "$1"' _ {} \;

# Optional second copy, e.g. user@backup.example.sa:/srv/ums-backups
if [ -n "${BACKUP_RSYNC_TARGET:-}" ]; then
  rsync -a --delete --exclude '.partial-*' \
    -e "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes" \
    /backups/ "$BACKUP_RSYNC_TARGET/" && echo "backup: copied to $BACKUP_RSYNC_TARGET"
fi
