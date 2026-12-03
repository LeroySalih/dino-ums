#!/usr/bin/env bash
# Encrypt backups made before encryption was turned on, in place, and delete
# their unencrypted files. Needs BACKUP_AGE_RECIPIENTS set and the backup
# service running with it. Run from deploy/.
set -euo pipefail
cd "$(dirname "$0")/.."
docker compose exec -T backup /usr/local/bin/encrypt-existing.sh
