-- Sign-up in line with the company GDPR plan (Leroy, Dec 21 2026; design
-- rules 2, 3, 5, 7, 10, 11, 13, 18 and 25). docs/design/18-gdpr-sign-up.md.
--
-- 1. What a class link or join code asks a pupil for (rule 2). The required
--    pupil data is a UMS id, a username, a password or PIN and class
--    memberships. A school may switch on asking for names, and separately an
--    email address instead of a username. Both start OFF for new schools.
--    Schools already in UMS keep asking for names (what their join page did
--    before), but stop offering email until a school admin switches it on.
alter table school
  add column if not exists join_ask_names boolean not null default false,
  add column if not exists join_ask_email boolean not null default false;
update school set join_ask_names = true;

-- 2. The age check a pupil passed to sign up alone (rule 10). The answer
--    (month and year of birth) is never kept: only which check it was and when.
alter table account
  add column if not exists age_check_method text,
  add column if not exists age_check_min_age int,
  add column if not exists age_check_at timestamptz,
  -- When UMS last saw Keycloak say this account's email address is verified.
  -- A parent needs a verified address to set up a child's home account.
  add column if not exists email_verified_at timestamptz,
  -- 3. A child's home account made by a parent (rule 10: under-13s at home
  --    only through a verified parent account). Null for everyone else.
  add column if not exists home_parent_account_id uuid references account(id) on delete set null,
  -- A parent's account made at /signup/parent (adult, verified email).
  add column if not exists parent_signed_up_at timestamptz;

-- Sign-up kinds: a parent's own account, and a teacher signing up a new school.
alter table signup_session drop constraint signup_session_kind_check;
alter table signup_session add constraint signup_session_kind_check
  check (kind in ('teacher','pupil','existing','web','self','parent','school'));
-- The new school's details, kept only for the hour the sign-up takes.
alter table signup_session add column if not exists school_form jsonb;

-- A parent who sets up a child's home account accepts for that child (rule 25).
alter table parent_acceptance drop constraint parent_acceptance_confirmed_via_check;
alter table parent_acceptance add constraint parent_acceptance_confirmed_via_check
  check (confirmed_via in ('school_code', 'home_account'));

-- Private settings for each home account (rule 5): leaderboards, rankings and
-- showing work to others start off. The parent sets them for a child they set
-- up; a pupil who signed up alone sets their own.
create table if not exists home_settings (
  group_id     uuid primary key references "group"(id) on delete cascade,
  leaderboards boolean not null default false,
  rankings     boolean not null default false,
  sharing      boolean not null default false,
  updated_at   timestamptz not null default now(),
  updated_by   uuid
);

-- Home data is deleted 90 days after a paid subscription lapses, after a
-- reminder to renew or export (rule 13). When the reminder went.
alter table "group" add column if not exists home_lapse_reminded_at timestamptz;

-- 5. A school a teacher signed up themselves (rule 11, 25): who, and how.
alter table school
  add column if not exists signed_up_by_account uuid,
  add column if not exists signed_up_at timestamptz;
