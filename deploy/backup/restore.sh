#!/bin/sh
# Restores one backup folder. Called by scripts/restore.sh, which stops
# Keycloak and UMS first. Usage: restore.sh /backups/<timestamp>
set -eu
dir="${1:?usage: restore.sh /backups/<timestamp>}"
[ -f "$dir/SHA256SUMS" ] || { echo "restore: $dir has no SHA256SUMS"; exit 1; }
(cd "$dir" && sha256sum -c SHA256SUMS)
for db in keycloak ums; do
  echo "restore: $db"
  psql -v ON_ERROR_STOP=1 -d postgres -c "drop database if exists $db with (force)" -c "create database $db owner $db"
  pg_restore --exit-on-error --no-owner --role="$db" --dbname="$db" "$dir/$db.dump"
done
echo "restore: UMS signing key"
find /ums-data -mindepth 1 -delete
tar -C /ums-data -xzf "$dir/ums-data.tgz"
echo "restore: done from $dir"
