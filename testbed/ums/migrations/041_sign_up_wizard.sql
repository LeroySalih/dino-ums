-- The sign-up wizard for home accounts, and a parent ending their permission
-- (Leroy, Dec 27 2026; GDPR design rules 2, 5, 7 and 10;
-- docs/design/21-sign-up-wizard.md).

-- One sign-up in progress. What the person typed (a username, an email
-- address, a password not yet used) is in "sealed": encrypted with a key that
-- only the browser's cookie holds, so this table alone says nothing. Rows go
-- when they expire; the password goes as soon as the account is made.
create table signup_wizard (
  id_hash            text primary key,              -- sha256 of the cookie
  flow               text not null check (flow in ('pupil','parent')),
  app_code           text references app(code) on delete set null,
  return_to          text,
  sealed             bytea not null,
  account_id         uuid references account(id) on delete cascade,  -- once made: the pupil's, or the parent's
  email_token_hash   text unique,                   -- sha256 of the emailed link's token
  email_confirmed_at timestamptz,
  emails_sent        int not null default 0,
  busy_at            timestamptz,                   -- an account is being made right now (double clicks)
  created_at         timestamptz not null default now(),
  expires_at         timestamptz not null default now() + interval '2 hours'
);
create index signup_wizard_expires on signup_wizard (expires_at);

-- A parent ended their permission for a home account: the child's sign-in
-- stopped then, and everything is deleted at "group".delete_after.
alter table "group" add column home_ended_at timestamptz;

-- Rule 5: a home account has no leaderboard, ranking or sharing settings any
-- more. Everything a parent or pupil had switched on goes back to off. The
-- empty table stays for now, so the image before this one still runs.
update home_settings set leaderboards = false, rankings = false, sharing = false;
