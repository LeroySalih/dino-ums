#!/bin/sh
# Restores one backup folder over the live databases. Called by
# scripts/restore.sh, which stops Keycloak and UMS first.
#   restore.sh /backups/<timestamp>    (encrypted backups: private key on stdin)
set -eu
set -o pipefail
. /usr/local/bin/common.sh
dir="${1:?usage: restore.sh /backups/<timestamp>}"
in_use   # not deleted for its age half way
# One that is being made is finished first. 75: nothing was changed, so scripts/restore.sh opens UMS again.
no_backups_now || { echo "restore: STOPPED: a backup has been running for 20 minutes. Nothing was changed. If it is stuck: docker compose restart backup, then restore again." >&2; exit 75; }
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

# Who has been deleted until now: the backup brings them back (GDPR rule 31).
# On a new server there is no UMS database yet, and nothing to save.
if [ "$(psql -d postgres -tAc "select count(*) from pg_database where datname = 'ums'")" = 1 ]; then
  save_deleted || echo "restore: WARNING: could not read who was deleted since the last nightly backup. Delete them again by hand (the rights log has the requests)."
fi

for db in keycloak ums; do
  echo "restore: $db"
  psql -v ON_ERROR_STOP=1 -d postgres -c "drop database if exists $db with (force)" -c "create database $db owner $db"
  # As deploy/postgres/init.sh did: only its own login may open it. A new database lets every login in.
  psql -v ON_ERROR_STOP=1 -d postgres -c "revoke all on database $db from public"
  # And UMS's everyday login (postgres/ums-logins.sh). Its rights on the tables come from ums-migrate, before UMS opens.
  [ "$db" != ums ] || psql -v ON_ERROR_STOP=1 -d postgres -c "do \$\$ begin if exists (select from pg_roles where rolname = 'ums_app') then grant connect on database ums to ums_app; end if; end \$\$"
  open_file "$dir" "$db.dump" "$identity" | pg_restore --exit-on-error --no-owner --role="$db" --dbname="$db"
done
echo "restore: UMS signing key"
find /ums-data -mindepth 1 -delete
open_file "$dir" ums-data.tgz "$identity" | tar -C /ums-data -xzf -
echo "restore: done from $dir"
