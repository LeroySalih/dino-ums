#!/bin/sh
# The second copy of UMS's backups, with a real rsync into another folder: what is too old goes there too, and nothing
# that happens to the backups here empties it. Run by scripts/release-test.sh in the backup image.
set -eu
. "${COMMON:-/usr/local/bin/common.sh}"
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
export BACKUPS="$t/here" BACKUP_RSYNC_TARGET="$t/there" BACKUP_KEEP_DAYS=14
mkdir "$BACKUPS" "$BACKUP_RSYNC_TARGET"
name() { date -u -d "@$(( $(date +%s) - $1 * 3600 ))" +%Y%m%dT%H%M%SZ; }
make() { b="$BACKUPS/$(name "$1")"; mkdir "$b"; for f in keycloak.dump ums.dump ums-data.tgz; do echo made-up > "$b/$f.age"; done; (cd "$b" && sha256sum -- * > SHA256SUMS); }
hourly() { prune; [ ! -e "$BACKUPS/.copy-to-do" ] || copy_away; }   # as prune.sh
is() { [ "$(ls -A "$BACKUP_RSYNC_TARGET" | wc -l)" -eq "$1" ] || { echo "FAILED  $2:"; ls -A "$BACKUP_RSYNC_TARGET"; exit 1; }; echo "   ok  $2"; }
make 0; make 100; make 250
copy_away; is 3 "everything is copied"
sleep 1; mv "$BACKUPS" "$t/lost"; mkdir "$BACKUPS"; : > "$BACKUPS/.copy-to-do"
hourly; copy_away; is 3 "with no backup here at all, the second copy is left alone"
make 0; copy_away; is 4 "with only a new one here, the others stay there"
rm -rf "$BACKUPS"; mv "$t/lost" "$BACKUPS"; make 334
copy_away; is 5 "back to normal: nothing is lost there"
PRUNE_NOW=$(( $(date +%s) + 7200 )); export PRUNE_NOW
real="$BACKUP_RSYNC_TARGET"; BACKUP_RSYNC_TARGET="$t/off/line/there"
if hourly 2>/dev/null; then echo "FAILED  a second server that is off counts as done"; exit 1; fi
BACKUP_RSYNC_TARGET="$real"; is 5 "while it can't be reached, it still has the old one"
hourly; is 4 "an hour later the old one is gone there too"
[ ! -e "$BACKUPS/.copy-to-do" ] || { echo "FAILED  it goes on copying"; exit 1; }
echo "OK  the second copy"
