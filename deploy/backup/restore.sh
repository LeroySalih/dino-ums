#!/bin/sh
# Restores one backup folder over the live databases. Called by
# scripts/restore.sh, which stops Keycloak and UMS first.
#   restore.sh /backups/<timestamp>    (encrypted backups: private key on stdin)
set -eu
set -o pipefail
. /usr/local/bin/common.sh
dir="${1:?usage: restore.sh /backups/<timestamp>}"
[ -f "$dir/SHA256SUMS" ] || { echo "restore: $dir has no SHA256SUMS"; exit 1; }
(cd "$dir" && sha256sum -c SHA256SUMS)

identity=""
if ls "$dir"/*.age >/dev/null 2>&1; then
  identity=$(read_identity)
  trap 'rm -f "${identity:?}"' EXIT
  # Fail before touching anything if the key is wrong.
  open_file "$dir" ums-data.tgz "$identity" | tar -tzf - >/dev/null \
    || { echo "restore: could not decrypt with that key; nothing was changed."; exit 1; }
fi

for db in keycloak ums; do
  echo "restore: $db"
  psql -v ON_ERROR_STOP=1 -d postgres -c "drop database if exists $db with (force)" -c "create database $db owner $db"
  open_file "$dir" "$db.dump" "$identity" | pg_restore --exit-on-error --no-owner --role="$db" --dbname="$db"
done
echo "restore: UMS signing key"
find /ums-data -mindepth 1 -delete
open_file "$dir" ums-data.tgz "$identity" | tar -C /ums-data -xzf -
echo "restore: done from $dir"
