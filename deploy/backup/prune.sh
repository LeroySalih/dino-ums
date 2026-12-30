#!/bin/sh
# Every hour (entrypoint.sh): removes the backups that would soon be too old (common.sh), here and in the second copy.
set -eu
. /usr/local/bin/common.sh
prune
[ ! -e "${BACKUPS:-/backups}/.copy-to-do" ] || copy_away
