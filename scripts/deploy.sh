#!/usr/bin/env bash
# Deploy the latest main on the server in one step:
#
#   cd /opt/dino-ums && scripts/deploy.sh
#
# 1. git pull --ff-only (refuses if the server's copy has local changes).
# 2. Backup now (deploy/scripts/backup-now.sh), before any container changes,
#    so a bad upgrade can be rolled back. Skip with --no-backup.
# 3. docker compose build --pull, then up -d, and shows free disk space.
# 4. Waits for https://UMS_DOMAIN/health and prints the live schema version.
# 5. Only after a healthy deploy: removes Docker build cache and dangling
#    images. Volumes (Postgres, Keycloak, UMS signing key, certificates) are
#    never pruned, and nothing a container is using is removed.
#
# Options: --no-backup, --no-prune. HEALTH_TIMEOUT (seconds, default 300).
# The whole script sits in one { } block so bash reads it all before running:
# git pull may replace this file while it runs.
{
set -euo pipefail
self="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
cd "$(dirname "$0")/../deploy"  # compose project and .env live here

backup=yes
prune=yes
for arg in "$@"; do
  case "$arg" in
    --no-backup) backup=no ;;
    --no-prune) prune=no ;;
    -h|--help) sed -n '2,16p' "$self" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $arg (try --help)" >&2; exit 2 ;;
  esac
done

step() { printf '\n== %s\n' "$*"; }

[[ -f .env ]] || { echo "No deploy/.env found next to this script (expected /opt/dino-ums/deploy/.env)." >&2; exit 1; }
domain="$(grep -E '^UMS_DOMAIN=' .env | tail -1 | cut -d= -f2- | tr -d '"'"'"' ')"
[[ -n "$domain" ]] || { echo "UMS_DOMAIN is not set in .env." >&2; exit 1; }

branch="$(git rev-parse --abbrev-ref HEAD)"
[[ "$branch" == main ]] || { echo "The server is on branch '$branch', not main. Stopping." >&2; exit 1; }
old="$(git rev-parse --short HEAD)"

step "Pulling main (now at $old)"
git pull --ff-only
new="$(git rev-parse --short HEAD)"
if [[ "$old" == "$new" ]]; then
  echo "Already up to date at $new; rebuilding anyway."
else
  git log --oneline "$old..$new"
fi

# Backup after the pull: the backup reads the compose file, and pulling only
# changes files on disk, not the running containers, so a broken compose file
# on the server can be fixed by the pull instead of blocking it.
if [[ "$backup" == yes ]]; then
  step "Backup before rebuilding"
  scripts/backup-now.sh
fi

step "Building and starting containers"
docker compose build --pull
docker compose up -d
echo
echo "Disk after the build:"
df -h /

step "Waiting for https://$domain/health"
timeout="${HEALTH_TIMEOUT:-300}"
deadline=$(( SECONDS + timeout ))
body=""
until body="$(curl -fsS --max-time 10 "https://$domain/health" 2>/dev/null)" && [[ "$body" == *'"ok":true'* ]]; do
  if (( SECONDS >= deadline )); then
    echo "UMS is not healthy after ${timeout}s." >&2
    docker compose ps >&2
    echo >&2
    echo "Logs: cd $PWD && docker compose logs --tail 100 ums keycloak" >&2
    echo "Roll back: cd $PWD && git checkout $old && docker compose up -d --build" >&2
    echo "(and restore the backup just taken if the database changed)." >&2
    exit 1
  fi
  sleep 5
done
schema="$(sed -n 's/.*"schema":"\{0,1\}\([^",}]*\).*/\1/p' <<<"$body")"
echo "Healthy. Schema: ${schema:-unknown}"
docker compose ps

if [[ "$prune" == yes ]]; then
  step "Removing Docker build cache and dangling images"
  before="$(df -h --output=avail / | tail -1 | tr -d ' ')"
  docker builder prune --all --force
  docker image prune --force          # dangling (untagged) images only
  after="$(df -h --output=avail / | tail -1 | tr -d ' ')"
  echo "Free disk: $before before the purge, $after after."
fi

step "Deployed $old -> $new, schema ${schema:-unknown}, $(df -h --output=avail / | tail -1 | tr -d ' ') disk free"
exit 0
}
