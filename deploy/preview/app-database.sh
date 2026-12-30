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
project="${PREVIEW_PROJECT:-ums-preview}" envf="${PREVIEW_ENV_FILE:-.env.preview}" saved="${APP_DATABASES_DIR:-.app-databases}" conf="${APPS_CONF:-deploy/postgres/apps.conf}"
fail() { echo "FAILED  $*" >&2; exit 1; }
[[ $# -eq 1 ]] || fail "usage: deploy/preview/app-database.sh <app>, with the passwords on standard input, or --again"

roles_of() { awk -v app="$1" '$1 == app { $1 = ""; print; found = 1 } END { exit !found }' "$conf"; }
# Roles belong to the whole Postgres server, not to one database: two apps must never share one.
twice="$(awk '!/^[[:space:]]*(#|$)/ { for (i = 2; i <= NF; i++) { r = $i; sub(/^jobs:/, "", r); if (seen[r]++) print r } }' "$conf")"
[[ -z "$twice" ]] || fail "$conf names the same role twice: $twice"
inside() { docker compose -p "$project" --env-file "$envf" -f deploy/preview.compose.yml exec -T postgres "$@"; }

make() { # app; passwords on standard input
  local app="$1" db="${1//-/_}" roles
  roles="$(roles_of "$app")" || fail "$app is not in $conf"
  inside sh -c "$(cat deploy/postgres/app-database.sh)" app-database.sh "$db" "$roles"
  ( umask 077; mkdir -p "$saved"
    inside psql -X -U postgres -d postgres -qtAc "select substr(rolname, length('$db') + 2) || '=' || rolpassword from pg_authid
      where rolname in ('${db}_owner', '${db}_app', '${db}_jobs') and rolpassword is not null order by 1" </dev/null >"$saved/$app.new"
    mv "$saved/$app.new" "$saved/$app" )
}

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

[[ "$1" =~ ^[a-z][a-z0-9-]*$ ]] || fail "'$1' is not an app's name"
[[ ! -t 0 ]] || fail "give the passwords on standard input, not here"
[[ -f "$envf" ]] || fail "the UMS preview is not set up yet: run scripts/preview.sh first"
make "$1"
