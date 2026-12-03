-- Platform admin API (src/admin.js), used by the UMS admin MCP server.

-- Why a school was verified or rejected.
alter table school add column verification_note text;

-- The only way a person's name leaves UMS through the admin API:
-- first name plus the first letter of the family name ("Sara A.").
-- Leroy's rule (Dec 3, 2026): the admin API, and so Claude, sees nothing more.
create function short_name(given text, family text) returns text
language sql immutable as $$
  select nullif(trim(coalesce(nullif(trim(given), ''), '?')
         || coalesce(' ' || upper(left(nullif(trim(family), ''), 1)) || '.', '')), '')
$$;

insert into app (code, name, keycloak_client_id) values ('ums-admin', 'UMS admin (Claude connector)', 'claude-ums-mcp')
  on conflict do nothing;
