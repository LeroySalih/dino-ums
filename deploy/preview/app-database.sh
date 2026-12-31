#!/usr/bin/env bash
# Gives an app's preview its own database on the UMS preview's Postgres, with its own logins, or
# brings them up to date. Made for the server dashboard's "Database" step, which makes the passwords on this
# server. Run as deploy, in the UMS preview's folder. Prints no password. Safe to run again.
#   printf 'owner=%s\napp=%s\njobs=%s\n' "$OWNER_PW" "$APP_PW" "$JOBS_PW" | deploy/preview/app-database.sh maths-ranger
#   deploy/preview/app-database.sh --again    every app's again, with the passwords it had (scripts/preview.sh, on each start)
# The app must be listed in deploy/postgres/apps.conf. The jobs line is only for an app with a jobs role
# there. Passwords: 32 or more letters, digits, - and _.
#
# Only the stored form of each password is kept (Postgres's own, SCRAM), in .app-databases here, to put the
# logins back after a reset. It is no use for signing in. The app's server joins the network apps-db, and connects
# to ums-postgres:5432, database <app> with _ for -, as <database>_owner, _app or _jobs.
set -euo pipefail
cd "$(dirname "$0")/../.."
. deploy/postgres/apps-lib.sh
project="${PREVIEW_PROJECT:-ums-preview}" envf="${PREVIEW_ENV_FILE:-.env.preview}" saved="${APP_DATABASES_DIR:-.app-databases}"
[[ $# -eq 1 ]] || fail "usage: deploy/preview/app-database.sh <app>, with the passwords on standard input, or --again"
inside() { docker compose -p "$project" --env-file "$envf" -f deploy/preview.compose.yml exec -T postgres "$@"; }

make() { # app; passwords on standard input
  local app="$1" db="${1//-/_}"
  make_database "$app"
  ( umask 077; mkdir -p "$saved"
    inside psql -X -U postgres -d postgres -qtAc "select substr(rolname, length('$db') + 2) || '=' || rolpassword from pg_authid
      where rolname in ('${db}_owner', '${db}_app', '${db}_jobs') and rolpassword is not null order by 1" </dev/null >"$saved/$app.new"
    mv "$saved/$app.new" "$saved/$app" )
}

if [[ "$1" == --after-reset ]]; then   # what scripts/preview.sh --reset says at its end
  echo "TO DO  The apps' own databases are empty now. On the dashboard, press Redeploy now on the preview of each app, so it makes its tables again:"
  for app in $(apps); do echo "         $app"; done
  exit 0
fi

if [[ "$1" == --again ]]; then
  shopt -s nullglob
  files=("$saved"/*); n=0
  for f in "${files[@]}"; do
    app="${f##*/}"; [[ "$app" != *.new ]] || continue
    roles_of "$app" >/dev/null || { echo "SKIPPED  $app has saved logins but is not in $conf"; continue; }
    make "$app" <"$f"; n=$((n + 1))
  done
  echo "OK  $n app database(s) on the preview's Postgres"
  exit 0
fi

one_app "$1"
[[ -f "$envf" ]] || fail "the UMS preview is not set up yet: run scripts/preview.sh first"
make "$1"
