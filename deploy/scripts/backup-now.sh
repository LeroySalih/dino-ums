#!/usr/bin/env bash
# Take a backup now (for example before an upgrade). Run from deploy/.
set -euo pipefail
cd "$(dirname "$0")/.."
docker compose exec backup /usr/local/bin/backup.sh
