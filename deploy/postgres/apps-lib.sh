# Shared by deploy/preview/app-database.sh and deploy/scripts/app-database.sh. Sourced, not run, from the repo's
# folder. They set inside(): how to run a command in their Postgres container.
conf="${APPS_CONF:-deploy/postgres/apps.conf}"
fail() { echo "FAILED  $*" >&2; exit 1; }
roles_of() { awk -v app="$1" '$1 == app { $1 = ""; print; found = 1 } END { exit !found }' "$conf"; }
apps() { awk '!/^[[:space:]]*(#|$)/ { print $1 }' "$conf"; }
# Roles belong to the whole Postgres server, not to one database: two apps must never share one.
twice="$(awk '!/^[[:space:]]*(#|$)/ { for (i = 2; i <= NF; i++) { r = $i; sub(/^jobs:/, "", r); if (seen[r]++) print r } }' "$conf")"
[[ -z "$twice" ]] || fail "$conf names the same role twice: $twice"
make_database() { # app; passwords on standard input
  local roles; roles="$(roles_of "$1")" || fail "$1 is not in $conf"
  inside sh -c "$(cat deploy/postgres/app-database.sh)" app-database.sh "${1//-/_}" "$roles"
}
one_app() { # what a person or the dashboard gave: one app's name, and the passwords on standard input
  [[ "$1" =~ ^[a-z][a-z0-9-]*$ ]] || fail "'$1' is not an app's name"
  [[ ! -t 0 ]] || fail "give the passwords on standard input, not here"
}
