#!/bin/sh
# Every hour (entrypoint.sh): removes the backups that would soon be too old (common.sh), here and in the second copy.
set -eu
. /usr/local/bin/common.sh
n=$(backups | wc -l)
prune
[ "$(backups | wc -l)" -eq "$n" ] || copy_away
