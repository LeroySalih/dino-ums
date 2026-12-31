#!/bin/sh
# Restores one backup folder over the live databases. Called by scripts/restore.sh.
#   restore.sh ask /backups/<timestamp>    On stdin: the private key, if any, and a line ".". Says "restore: ready" when it
#      has the lock and the backup and key are good, and goes on only when it then reads "go": Keycloak and UMS are stopped.
#   restore.sh /backups/<timestamp>        without asking (encrypted backups: private key on stdin)
set -eu
set -o pipefail
. /usr/local/bin/common.sh
ask=""; [ "${1:-}" != ask ] || { ask=yes; shift; }
dir="${1:?usage: restore.sh /backups/<timestamp>}"
in_use   # not deleted for its age half way
# One that is being made is finished first. 75: gave up, and nothing was changed.
no_backups_now || { echo "restore: STOPPED: a backup has been running for 20 minutes. Nothing was changed. If it is stuck: docker compose restart backup, then restore again." >&2; exit 75; }
[ -f "$dir/SHA256SUMS" ] || { echo "restore: $dir has no SHA256SUMS"; exit 1; }
(cd "$dir" && sha256sum -c SHA256SUMS)

identity="" key=""
if [ -n "$ask" ]; then while IFS= read -r line && [ "$line" != . ]; do key="$key$line
"; done; fi
if ls "$dir"/*.age >/dev/null 2>&1; then
  if [ -n "$ask" ]; then identity=$(printf '%s' "$key" | read_identity); else identity=$(read_identity); fi
  trap 'rm -f "${identity:?}"' EXIT
  # Fail before touching anything if the key is wrong.
  open_file "$dir" ums-data.tgz "$identity" | tar -tzf - >/dev/null \
    || { echo "restore: could not decrypt with that key; nothing was changed."; exit 1; }
fi

if [ -n "$ask" ]; then
  echo "restore: ready"
  answer=""; IFS= read -r answer || true
  [ "$answer" = go ] || { echo "restore: STOPPED: UMS and sign-in could not be closed. Nothing was changed." >&2; exit 75; }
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
