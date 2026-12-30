#!/bin/sh
# Test-restores one backup into scratch databases (verify_keycloak,
# verify_ums), counts what came back, then drops them. The live databases are
# not touched and nothing needs to stop.
#   verify.sh /backups/<timestamp> [--sealed]    (encrypted backups: private key on stdin)
# --sealed: its messages go to stderr, and stdout is only the fields UMS keeps encrypted, still
# encrypted, for scripts/verify-backup.sh to try UMS's key on (this container doesn't have that key).
set -eu
set -o pipefail
. /usr/local/bin/common.sh
export PGOPTIONS="-c client_min_messages=warning"
dir="${1:?usage: verify.sh /backups/<timestamp> [--sealed]}"
exec 3>&1
[ "${2:-}" != --sealed ] || exec 1>&2
in_use   # not deleted for its age half way
[ -f "$dir/SHA256SUMS" ] || { echo "verify: $dir has no SHA256SUMS"; exit 1; }
(cd "$dir" && sha256sum -c SHA256SUMS)

identity=""
if ls "$dir"/*.age >/dev/null 2>&1; then
  identity=$(read_identity)
else
  echo "verify: WARNING: this backup is NOT encrypted"
fi
cleanup() {
  if [ -n "$identity" ]; then rm -f "${identity:?}"; fi
  for db in keycloak ums; do
    psql -q -d postgres -c "drop database if exists verify_$db with (force)" >/dev/null 2>&1 || true
  done
}
trap cleanup EXIT
if [ -n "$identity" ]; then
  open_file "$dir" ums-data.tgz "$identity" 2>/dev/null | tar -tzf - >/dev/null 2>&1 \
    || { echo "verify: FAILED: that key cannot decrypt this backup (wrong key, or the backup was made for a different key)"; exit 1; }
fi

for db in keycloak ums; do
  psql -q -v ON_ERROR_STOP=1 -d postgres -c "drop database if exists verify_$db with (force)" -c "create database verify_$db" -c "revoke all on database verify_$db from public"
  open_file "$dir" "$db.dump" "$identity" | pg_restore --exit-on-error --no-owner --no-privileges --dbname="verify_$db"
  tables=$(psql -tA -d "verify_$db" -c "select count(*) from information_schema.tables where table_schema not in ('pg_catalog','information_schema')")
  echo "verify: $db restored, $tables tables"
done
users=$(psql -tA -d verify_keycloak -c "select count(*) from user_entity" 2>/dev/null || echo "?")
echo "verify: keycloak has $users user records"
files=$(open_file "$dir" ums-data.tgz "$identity" | tar -tzf - | grep -vc '/$' || true)
echo "verify: ums-data.tgz has $files file(s) (signing key)"
if [ "${2:-}" = --sealed ]; then sealed_fields verify_ums >&3; fi
echo "verify: OK, $dir can be restored"
