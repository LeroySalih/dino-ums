-- Events of Keycloak's own admin realm ("master") are copied into the audit log
-- as well (src/keycloakevents.js). 051 is the parent link emails, 052 the rule 15 alerts.
alter table keycloak_event_copy drop constraint keycloak_event_copy_kind_check;
alter table keycloak_event_copy add constraint keycloak_event_copy_kind_check
  check (kind in ('user','admin','console_user','console_admin'));
insert into keycloak_event_copy (kind) values ('console_user'), ('console_admin');
