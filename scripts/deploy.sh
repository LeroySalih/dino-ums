#!/usr/bin/env bash
# Deploy the latest main on the server in one step:
#
#   cd /opt/dino-ums && scripts/deploy.sh
#
# 1. git pull --ff-only (refuses if the server's copy has local changes).
# 2. Backup now (deploy/scripts/backup-now.sh), before any container changes,
#    so a bad upgrade can be rolled back. Skip with --no-backup.
# 3. docker compose build --pull, then up -d, and shows free disk space. If UMS or
#    Keycloak is not healthy in time, it starts Caddy anyway, so the other sites on
#    this server open, and tries again: up to UP_TRIES times (default 6), 30 seconds
#    apart, for START_TIMEOUT seconds at most (default 300).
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
    -h|--help) sed -n '2,18p' "$self" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $arg (try --help)" >&2; exit 2 ;;
  esac
done

step() { printf '\n== %s\n' "$*"; }

[[ -f .env ]] || { echo "No deploy/.env found next to this script (expected /opt/dino-ums/deploy/.env)." >&2; exit 1; }
domain="$(grep -E '^UMS_DOMAIN=' .env | tail -1 | cut -d= -f2- | tr -d '"'"'"' ')"
[[ -n "$domain" ]] || { echo "UMS_DOMAIN is not set in .env." >&2; exit 1; }

branch="$(git rev-parse --abbrev-ref HEAD)"
me="sudo -u $(id -un)"   # the commands printed below must run as whoever owns this copy: on the UK server, deploy
to_main="cd $PWD && $me git checkout main"
if [[ "$branch" == HEAD ]]; then
  echo "This server was taken back to an older version ($(git rev-parse --short HEAD)), so nothing was deployed. Return it to main, then release again: $to_main" >&2; exit 1
fi
[[ "$branch" == main ]] || { echo "The server is on branch '$branch', not main. Stopping." >&2; exit 1; }
old="$(git rev-parse --short HEAD)"

step "Pulling main (now at $old)"
git pull --ff-only
new="$(git rev-parse --short HEAD)"
if [[ "$old" == "$new" ]]; then
  echo "Already up to date at $new; rebuilding anyway."
  # Released again after a failure: going back means the version before the last pull, not this one.
  old="$(git rev-parse --short 'main@{1}' 2>/dev/null || echo "$new")"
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

failed() { # what is wrong
  { echo "$1"
    docker compose ps -a || true
    echo
    echo "What to do now:"
    echo "1. See why:  cd $PWD && $me docker compose logs --tail 100 ums keycloak"
    echo "2. Often it only needed longer. Start what is missing (safe to repeat):  cd $PWD && $me docker compose up -d"
    echo "3. Or go back to the version before:"
    if [[ "$old" == "$new" ]]; then echo "   find its commit with:  cd $PWD && $me git log --oneline -5"; old="<commit>"; fi
    echo "   a. cd $PWD && $me git checkout $old && $me docker compose up -d --build"
    echo "   b. If that ends with 'unhealthy', wait a minute and run:  cd $PWD && $me docker compose up -d"
    echo "   c. Only if that version can't work with the changed database, restore the backup taken before this release"
    echo "      (everything saved since is lost). This lists the backups:  cd $PWD && $me scripts/restore.sh"
    echo "   d. Before the next release, return the server to main, or that release stops:  $to_main"
  } >&2
  exit 1
}

step "Building and starting containers"
docker compose build --pull
# up -d gives up as soon as UMS or Keycloak counts as unhealthy, and what waits for them is then not started, though
# they often come up a little later. Each try starts only what is missing.
tries="${UP_TRIES:-6}"; start_by=$(( SECONDS + ${START_TIMEOUT:-300} )); try=1
until docker compose up -d; do
  # Caddy carries every site on this server, not only UMS: open the others now.
  docker compose up -d --no-deps caddy || true
  if (( try >= tries || SECONDS >= start_by )); then failed "UMS, Keycloak or another part did not start (tries: $try)."; fi
  try=$((try + 1))
  echo "Not everything is healthy yet. Trying again in 30 seconds (try $try of $tries)."
  sleep 30
done
echo
echo "Disk after the build:"
df -h /

step "Waiting for https://$domain/health"
timeout="${HEALTH_TIMEOUT:-300}"
deadline=$(( SECONDS + timeout ))
body=""
until body="$(curl -fsS --max-time 10 "https://$domain/health" 2>/dev/null)" && [[ "$body" == *'"ok":true'* ]]; do
  if (( SECONDS >= deadline )); then
    failed "UMS does not answer at https://$domain/health after ${timeout}s."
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
