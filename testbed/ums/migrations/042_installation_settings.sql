-- The ways to sign up that a site admin can switch from the Installation page
-- (Leroy, Dec 27 2026; docs/design/13-installations.md).
--
-- One row at most, written at the first save. No row: the server's settings
-- file (deploy/.env) decides, as before. With a row, these four win over the
-- file. Everything else about an installation stays in the file.
create table installation_settings (
  only_row             boolean primary key default true check (only_row),
  self_signup          boolean not null,   -- Pupil
  self_signup_min_age  int     not null check (self_signup_min_age between 13 and 18),
  parent_home_accounts boolean not null,   -- Pupil + Parent
  school_pick_list     boolean not null,
  updated_at           timestamptz not null default now(),
  updated_by           uuid references account(id) on delete set null
);
