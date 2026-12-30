#!/usr/bin/env bash
# Gives an app its own database on the live UMS Postgres, with its own logins, or brings them up to date. For the
# server dashboard's "Database" step, which makes the passwords on this server, and for putting an app
# back on a rebuilt server. Run as deploy. Prints no password. Safe to run again: it never drops anything.
#   printf 'owner=%s\napp=%s\njobs=%s\n' "$OWNER_PW" "$APP_PW" "$JOBS_PW" | /opt/dino-ums/deploy/scripts/app-database.sh maths-ranger
# New passwords for logins that exist replace the old ones and leave the data alone: restart the app with them.
# The same input and answers as deploy/preview/app-database.sh. Nothing is kept here: the app's own .env is the only
# place with its passwords. Nothing restarts, and open connections stay. The app's server joins the network
# apps-db (docker-compose.yml) and connects to ums-postgres:5432. What each login is for: deploy/postgres/app-database.sh.
set -euo pipefail
cd "$(dirname "$0")/../.."
. deploy/postgres/apps-lib.sh
inside() { (cd deploy && docker compose exec -T postgres "$@"); }
[[ $# -eq 1 ]] || fail "usage: deploy/scripts/app-database.sh <app>, with the passwords on standard input"
one_app "$1"
inside getent hosts ums-postgres </dev/null >/dev/null || fail "UMS's Postgres is not running on the network apps-db yet: update UMS first (scripts/deploy.sh)"
make_database "$1"
