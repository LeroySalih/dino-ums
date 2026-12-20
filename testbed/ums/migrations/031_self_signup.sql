-- Pupil self sign-up and the school pick-list (GDPR design rules 10 and 18,
-- GDPR day 7, Leroy Dec 20 2026). Both only work where the installation
-- switches them on (UMS_SELF_SIGNUP, UMS_SCHOOL_PICK_LIST, src/installation.js);
-- the Saudi installation (the default) keeps both off and stays schools only.
-- Nothing here changes any existing row.
--
-- A pupil who signs up alone gets an account and one person in a 'home'
-- group of their own: no school, no class, no membership (rule 10:
-- self-signed-up accounts hold no school or class data). UMS keeps no age or
-- date of birth: the age check asks, checks and forgets (docs/design/14-self-sign-up.md).

alter table "group" drop constraint group_kind_check;
alter table "group" add constraint group_kind_check
  check (kind in ('organisation','school','solo_teacher','personal','home'));

-- When the account was made by the pupil alone (null for everyone else).
alter table account add column self_signed_up_at timestamptz;

-- Which apps take pupils who signed up alone (site admin ticks it; default no).
alter table app add column self_signup boolean not null default false;

-- The school pick-list (rule 18): schools of the installation's country,
-- loaded from a public list (scripts/load-school-directory.js). These are
-- not UMS schools and hold no people: the company may tell a school about
-- the apps, never the pupil.
create table school_directory (
  id           uuid primary key default gen_random_uuid(),
  name         text not null,
  town         text,
  country_code char(2) not null,
  ref          text not null,          -- the public list's own id (e.g. a URN)
  status       text not null default 'open' check (status in ('open','closed')),
  created_at   timestamptz not null default now(),
  unique (country_code, ref)
);
create index school_directory_name on school_directory (lower(name) text_pattern_ops);

-- A self-signed-up pupil's optional choice of school. One at most; the pupil
-- removes it at any time (the row is deleted). Only counts of schools with
-- 10 or more choices are ever shown.
create table school_pick (
  account_id   uuid primary key references account(id) on delete cascade,
  directory_id uuid not null references school_directory(id),
  picked_at    timestamptz not null default now()
);
create index school_pick_directory on school_pick (directory_id);

-- The short-lived session between the age check and the account form. It
-- records only that the check was passed, never the answer.
alter table signup_session drop constraint signup_session_kind_check;
alter table signup_session add constraint signup_session_kind_check
  check (kind in ('teacher','pupil','existing','web','self'));
