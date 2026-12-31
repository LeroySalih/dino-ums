#!/bin/sh
# Postgres's health check, live and on the preview: ready to use, and with UMS's two logins in place (design rule 39).
#   ums      owns the tables. Only the migration step (ums-migrate) uses it, before UMS starts.
#   ums_app  UMS itself: reads and changes rows, and can't change a table (src/migrate.js gives it that and no more).
# Here because everything waits for this on every server: new, older, restored or rebuilt. So nobody has a step to do.
# The password of ums_app is made here, on the server, and kept only in the volume ums-login, which UMS reads.
# It is in no settings file and no backup: a new server makes its own. Tests: scripts/release-test/upgrade.sh.
set -eu
# Over TCP: while a new database is being set up, Postgres answers on its socket only.
pg_isready -qU postgres -h 127.0.0.1
sql() { psql -X -v ON_ERROR_STOP=1 -U postgres -qtA "$@"; }
file=/ums-login/password

ready() {
  [ -s "$file" ] || return 1
  # The way UMS comes in: over the network, with the password.
  [ "$(PGPASSWORD="$(cat "$file")" psql -XqtA -h "$(hostname -i | cut -d' ' -f1)" -U ums_app -d ums -c 'select 1' 2>/dev/null)" = 1 ] || return 1
  # Migration 066 makes functions that run with ums.viewer set, which Postgres lets only its own login do otherwise.
  [ "$(sql -d ums <<'SQL'
select has_parameter_privilege('ums', 'ums.viewer', 'set')
   and pg_get_userbyid((select datdba from pg_database where datname = 'ums')) = 'ums'
   and not exists (select from pg_roles where rolname = 'ums_app' and (rolsuper or rolcreaterole or rolcreatedb or rolbypassrls or rolreplication))
   and not exists (select from pg_auth_members where member = 'ums_app'::regrole)
   and not exists (select from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r','p','v','m','S') and relowner = 'postgres'::regrole)
SQL
  )" = t ]
}
if ready; then exit 0; fi

if [ ! -s "$file" ]; then
  LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 48 > "$file.new"
  chmod 444 "$file.new"; mv "$file.new" "$file"   # only UMS has this volume
fi
# The statements hold passwords: keep them out of the log.
{
  echo "set client_min_messages = 'warning'; set log_statement = 'none'; set log_min_error_statement = 'panic'; set log_min_duration_statement = -1; begin;"
  # The preview had no login of its own for UMS until December 2026. On live postgres/init.sh made it.
  printf "\\\\set owner '%s'\n\\\\set app '%s'\n" "$(printf %s "$UMS_DB_PASSWORD" | sed "s/[\\\\']/\\\\&/g")" "$(cat "$file")"
  cat <<'SQL'
select format('create role ums login password %L', :'owner') where not exists (select from pg_roles where rolname = 'ums') \gexec
select 'create role ums_app' where not exists (select from pg_roles where rolname = 'ums_app') \gexec
alter role ums_app login noinherit nosuperuser nocreatedb nocreaterole nobypassrls noreplication password :'app';
select format('revoke %s from ums_app', roleid::regrole) from pg_auth_members where member = 'ums_app'::regrole \gexec
alter role ums set log_min_messages = 'log';
alter role ums_app set log_min_messages = 'log';
grant set on parameter ums.viewer to ums;
select 'alter database ums owner to ums' from pg_database where datname = 'ums' and datdba <> 'ums'::regrole \gexec
select 'revoke all on database ums from public' where has_database_privilege('public', 'ums', 'connect') \gexec
grant connect on database ums to ums_app;
commit;
SQL
} | sql -d postgres
# That preview's tables were made by Postgres's own login. An extension's own things stay as they are.
sql -d ums <<'SQL'
begin;
create temp table own on commit drop as
  select 'pg_class'::regclass as c, oid, format('alter %s %s owner to ums', case relkind when 'v' then 'view' when 'm' then 'materialized view' when 'S' then 'sequence' else 'table' end, oid::regclass) as todo
    from pg_class x where relnamespace = 'public'::regnamespace and relkind in ('r','p','v','m','S') and relowner = 'postgres'::regrole
     and not exists (select from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = x.oid and d.deptype in ('a','i') and x.relkind = 'S')
  union all
  select 'pg_proc'::regclass, oid, format('alter routine %s owner to ums', oid::regprocedure) from pg_proc where pronamespace = 'public'::regnamespace and proowner = 'postgres'::regrole
  union all
  select 'pg_type'::regclass, oid, format('alter type %s owner to ums', oid::regtype) from pg_type
   where typnamespace = 'public'::regnamespace and typowner = 'postgres'::regrole and typrelid = 0 and typelem = 0;
select todo from own where not exists (select from pg_depend d where d.classid = own.c and d.objid = own.oid and d.deptype = 'e') \gexec
commit;
SQL
ready
