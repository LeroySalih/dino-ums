#!/bin/sh
# Encrypts backups made before encryption was turned on: for each
# /backups/<timestamp>/ that still has plain .dump/.tgz files, checks them,
# writes the .age versions, rewrites SHA256SUMS and deletes the plain files.
set -eu
set -o pipefail
umask 077
. /usr/local/bin/common.sh
recipients=/tmp/backup-recipients
write_recipients "$recipients" || { echo "encrypt: set BACKUP_AGE_RECIPIENTS in .env first." >&2; exit 1; }
n=0
for dir in /backups/20*Z; do
  [ -d "$dir" ] || continue
  plain=$(cd "$dir" && ls keycloak.dump ums.dump ums-data.tgz 2>/dev/null || true)
  [ -n "$plain" ] || continue
  if ! (cd "$dir" && sha256sum -c -s SHA256SUMS); then
    echo "encrypt: $dir fails its checksums; skipped (delete it by hand)" >&2
    continue
  fi
  for f in $plain; do
    age --encrypt -R "$recipients" -o "$dir/$f.age.tmp" "$dir/$f"
    mv "$dir/$f.age.tmp" "$dir/$f.age"
  done
  (cd "$dir" && sha256sum -- *.age > SHA256SUMS.tmp && mv SHA256SUMS.tmp SHA256SUMS)
  for f in $plain; do
    # Overwrite before deleting. On SSD or VPS storage this is best effort.
    shred -u "${dir:?}/${f:?}" 2>/dev/null || rm -f "${dir:?}/${f:?}"
  done
  echo "encrypt: $dir done"
  n=$((n + 1))
done
echo "encrypt: $n old backup(s) encrypted"
