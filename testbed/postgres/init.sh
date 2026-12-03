#!/bin/sh
# Runs once, when the postgres volume is first created.
set -e
psql -v ON_ERROR_STOP=1 -U postgres <<SQL
create database keycloak;
create database ums;
create database dino;
SQL
psql -v ON_ERROR_STOP=1 -U postgres -d dino -f /seed/dino/schema.sql -f /seed/dino/seed.sql
