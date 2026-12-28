-- The other three ways in get a switch on the Installation page too: Guest,
-- Teacher and School (Leroy, Dec 27 2026; docs/design/13-installations.md).
--
-- Every way in is off until a site admin switches it on. That includes a page
-- saved before this migration: these three start off there as well. A switch
-- that is off stops new people only; accounts already made keep working.
alter table installation_settings
  add column guest   boolean not null default false,
  add column teacher boolean not null default false,
  add column school  boolean not null default false;
