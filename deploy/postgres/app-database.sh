#!/bin/sh
# Makes one app's own database on this Postgres, with its logins and roles, or brings them up to
# date. Runs inside the Postgres container, started by deploy/preview/app-database.sh. Safe to run again:
# it never drops a database, a login or anything an app made.
#   app-database.sh <database> <roles>    passwords on standard input, as owner=, app= and jobs= lines
# A password can also be the stored form Postgres keeps (SCRAM-SHA-256$...), to put a login back.
#
#   <db>_owner    owns the database and its tables: only for changing them, when the app starts
#   <db>_app      the app's everyday login: owns nothing, so row level security always applies to it
#   <db>_jobs     only with a jobs role: the app's background jobs
#   <db>_backup   for the server dashboard's backups: reads everything, row level security or not, and
#                 writes nothing. No password, and refused over the network: only from in this container.
set -eu
db="$1"; roles="$2"
case "$db" in ""|[!a-z]*|*[!a-z0-9_]*|postgres|ums|keycloak|dino|template*) echo "FAILED  '$db' can't be an app's database" >&2; exit 1 ;; esac

owner_pw=""; app_pw=""; jobs_pw=""
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    owner=*) owner_pw="${line#*=}" ;; app=*) app_pw="${line#*=}" ;; jobs=*) jobs_pw="${line#*=}" ;;
    "") ;; *) echo "FAILED  a line on standard input is not owner=, app= or jobs=" >&2; exit 1 ;;
  esac
done
good() { # name password: long enough to be a made-up one, or Postgres's stored form
  case "$2" in *[!A-Za-z0-9+/=:\$-]*) ;; SCRAM-SHA-256\$*) return 0 ;; esac
  case "$2" in *[!A-Za-z0-9_-]*) ;; ????????????????????????????????*) return 0 ;; esac
  echo "FAILED  the $1 password is missing, shorter than 32 characters, or has other characters than letters, digits, - and _" >&2; exit 1
}
jobs=""; plain=""
for r in $roles; do case "$r" in jobs:*) jobs="${r#jobs:}" ;; *) plain="$plain $r" ;; esac; done
for r in $plain $jobs; do case "$r" in [!a-z]*|*[!a-z0-9_]*|pg_*|postgres|ums|ums_*|keycloak) echo "FAILED  '$r' can't be an app's role" >&2; exit 1 ;; esac; done
good owner "$owner_pw"; good app "$app_pw"
if [ -n "$jobs" ]; then good jobs "$jobs_pw"
elif [ -n "$jobs_pw" ]; then echo "FAILED  a jobs password was given, but this app has no jobs login (deploy/postgres/apps.conf)" >&2; exit 1; fi

psql() { command psql -X -v ON_ERROR_STOP=1 -U postgres -qtA "$@"; }
login() { # name connections password-variable: made if missing, then set to exactly this
  echo "select format('create role %I', '$1') where not exists (select from pg_roles where rolname = '$1') \\gexec"
  echo "alter role $1 login noinherit nosuperuser nocreatedb nocreaterole nobypassrls noreplication connection limit $2;"
  [ -z "$3" ] || printf "\\\\set pw '%s'\nalter role %s password :'pw';\n" "$3" "$1"
}

# One transaction, so a run that fails changes no login. The statements hold passwords: keep them out of the log.
{
  echo "set client_min_messages = 'warning'; set log_statement = 'none'; set log_min_error_statement = 'panic'; set log_min_duration_statement = -1; begin;"
  echo "select pg_advisory_xact_lock(hashtext('app-database')) is null as x \\gset"
  login "${db}_owner" 3 "$owner_pw"
  login "${db}_app" 10 "$app_pw"
  [ -z "$jobs" ] || login "${db}_jobs" 3 "$jobs_pw"
  login "${db}_backup" 2 ""
  echo "alter role ${db}_backup inherit bypassrls password null;"
  echo "alter role ${db}_backup set default_transaction_read_only = on;"
  echo "grant pg_read_all_data to ${db}_backup with inherit true, set false;"
  for r in $plain $jobs; do
    echo "select format('create role %I', '$r') where not exists (select from pg_roles where rolname = '$r') \\gexec"
    echo "alter role $r nologin noinherit nosuperuser nocreatedb nocreaterole nobypassrls noreplication password null;"
  done
  # May switch to these (set local role), but has none of their rights until it does.
  for r in $plain; do echo "grant $r to ${db}_app with inherit false, set true, admin false;"; done
  # The jobs login always counts as its role: no switching needed, and what the role may do it may do.
  [ -z "$jobs" ] || { echo "alter role ${db}_jobs inherit;"; echo "grant $jobs to ${db}_jobs with inherit true, set true, admin false;"
    echo "select format('revoke %I from %I', '$jobs', '${db}_app') where pg_has_role('${db}_app', '$jobs', 'member') \\gexec"; }
  # One slow or forgotten query, or one huge sort, must not hold up sign-in for every app.
  for l in "${db}_owner" "${db}_app" ${jobs:+"${db}_jobs"}; do
    echo "alter role $l set idle_in_transaction_session_timeout = '60s'; alter role $l set temp_file_limit = '512MB';"
  done
  # The first line of an error can hold a value too (invalid input syntax for type integer: "..."). The app gets every
  # error itself, so none is kept in Postgres's log. Not for the logins to change.
  for l in "${db}_owner" "${db}_app" ${jobs:+"${db}_jobs"}; do echo "alter role $l set log_min_messages = 'log';"; done
  echo "alter role ${db}_app set statement_timeout = '30s';"
  echo "commit;"
} | psql -d postgres

if [ "$(psql -d postgres -c "select count(*) from pg_database where datname = '$db'")" = 0 ]; then
  psql -d postgres -c "create database $db owner ${db}_owner"
  echo "OK  database $db made, empty"
else
  psql -d postgres -c "alter database $db owner to ${db}_owner"
  echo "OK  database $db is there already"
fi
# A new database lets every login in. Close every one on this server (their owners keep their rights), then open only this one to its app.
psql -d postgres -c "select format('revoke all on database %I from public;', datname) from pg_database where datname <> 'template0'" | psql -d postgres
psql -d postgres -c "grant connect on database $db to ${db}_app, ${db}_backup${jobs:+, ${db}_jobs}"

# Who may connect to what (pg_hba.conf, read from the top): these logins reach their own database and no other.
hba="$(psql -d postgres -c 'show hba_file')"
begin="# app database $db: begin (deploy/postgres/app-database.sh)"; end="# app database $db: end"
logins="${db}_owner,${db}_app${jobs:+,${db}_jobs}"
umask 077
{
  echo "$begin"
  echo "local $db ${db}_backup trust"
  echo "local all ${db}_backup reject"
  echo "host all ${db}_backup all reject"
  echo "host $db $logins all scram-sha-256"
  echo "host all $logins all reject"
  echo "local all $logins reject"
  echo "$end"
  awk -v b="$begin" -v e="$end" '$0 == b { skip = 1 } !skip { print } $0 == e { skip = 0 }' "$hba"
} > "$hba.new"
if cmp -s "$hba.new" "$hba"; then rm -f "$hba.new"
else
  cp -p "$hba" "$hba.before"
  cat "$hba.new" > "$hba"; rm -f "$hba.new"
  if [ "$(psql -d postgres -c 'select count(*) from pg_hba_file_rules where error is not null')" != 0 ]; then
    cat "$hba.before" > "$hba"; echo "FAILED  Postgres refuses the connection rules; the old ones are back" >&2; exit 1
  fi
  psql -d postgres -c 'select pg_reload_conf()' >/dev/null
fi
echo "OK  logins $logins, and ${db}_backup inside this container only"
