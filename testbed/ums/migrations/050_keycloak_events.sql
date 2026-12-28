-- Keycloak's saved sign-in and admin events are copied into the audit log
-- (src/keycloakevents.js): Keycloak deletes them after 30 days, the audit log
-- keeps them 6 years.

-- The event's own id, so none is copied twice.
alter table audit_log add column source_id text;
create unique index audit_log_source on audit_log (source_id) where source_id is not null;

create table keycloak_event_copy (
  kind        text primary key check (kind in ('user','admin')),
  copied_to   timestamptz not null default 'epoch', -- the newest event copied
  last_ok_at  timestamptz not null default now()
);
insert into keycloak_event_copy (kind) values ('user'), ('admin');
