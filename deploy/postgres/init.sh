#!/bin/sh
# Runs once, when the postgres volume is first created: one role and one
# database each for Keycloak and UMS. Passwords come from .env.
set -e
psql -v ON_ERROR_STOP=1 -U postgres \
  -v kc_pw="$KEYCLOAK_DB_PASSWORD" -v ums_pw="$UMS_DB_PASSWORD" <<'SQL'
create role keycloak login password :'kc_pw';
create role ums login password :'ums_pw';
create database keycloak owner keycloak;
create database ums owner ums;
-- Their failed queries are in their own logs, without values; Postgres's log would hold some (deploy/README.md, "Postgres's log").
alter role keycloak set log_min_messages = 'log';
alter role ums set log_min_messages = 'log';
-- Some of UMS's functions run with ums.viewer set (testbed/ums/migrations/066). Postgres lets an ordinary login make those only with this.
grant set on parameter ums.viewer to ums;
revoke all on database keycloak from public;
revoke all on database ums from public;
SQL
