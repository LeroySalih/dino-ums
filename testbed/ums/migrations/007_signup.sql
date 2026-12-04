-- Central sign-up (Leroy, Dec 4, 2026): apps send people to UMS to create an
-- account; UMS runs the age gate, makes the teacher's or pupil's own group and
-- records which apps the account uses. See docs/design/08-sign-up.md.

-- The per-country age gate (docs/design/01-data-model.md, section 4).
-- A country with no row gets no self-signup at all (the strictest rule).
create table country_consent_rule (
  country_code     char(2) primary key,
  min_signup_age   smallint not null,     -- below this, no self-signup at all
  consent_age      smallint not null,     -- below this, a parent must consent
  consent_method   text not null check (consent_method in ('parent_email','school_only','none')),
  notes            text,
  updated_by       uuid references account(id),
  updated_at       timestamptz not null default now(),
  check (consent_age >= min_signup_age)
);

-- Saudi Arabia (Leroy, Dec 4 2026): pupils 13 and over may sign up on their
-- own with no parent check; under 13 use a teacher-made pupil card.
insert into country_consent_rule (country_code, min_signup_age, consent_age, consent_method, notes) values
  ('SA', 13, 13, 'none', 'Leroy, Dec 4 2026: 13+ alone; under 13 uses a teacher-made pupil card')
on conflict do nothing;

create table consent_record (
  id                  uuid primary key default gen_random_uuid(),
  subject_account_id  uuid not null references account(id),
  method              text not null,
  guardian_email      citext,
  guardian_account_id uuid references account(id),
  policy_version      text not null,
  status              text not null default 'requested'
                      check (status in ('requested','granted','refused','withdrawn','expired')),
  requested_at        timestamptz not null default now(),
  decided_at          timestamptz,
  evidence            jsonb not null default '{}'
);

-- Apps: may anyone who signs in use it (open), or only after a yes
-- (approval)? And where may UMS send people back to after sign-up?
alter table app add column access_policy text not null default 'open' check (access_policy in ('open','approval'));
alter table app add column return_urls text[] not null default '{}';   -- URL prefixes, e.g. https://materials.mr-salih.org/

-- Which apps an account uses. Made at sign-up and the first time the account
-- signs in to another app. Not an entitlement: features still come from plans.
create table app_access (
  account_id  uuid not null references account(id),
  app_code    text not null references app(code),
  status      text not null default 'active' check (status in ('active','pending','revoked')),
  source      text not null check (source in ('signup','first_sign_in','admin','import')),
  granted_at  timestamptz not null default now(),
  primary key (account_id, app_code)
);

-- Everyone already in UMS uses DINO (the import). Only if the app row exists.
insert into app_access (account_id, app_code, source)
  select a.id, 'dino', 'import' from account a where exists (select 1 from app where code = 'dino')
on conflict do nothing;

-- One sign-up in progress: what the person told UMS before Keycloak's form.
-- Short-lived; nothing here is kept once the account is made.
create table signup_session (
  id               uuid primary key default gen_random_uuid(),
  kind             text not null check (kind in ('teacher','pupil','existing')),
  app_code         text references app(code),
  return_to        text,
  country_code     char(2),
  birth_year_month date,
  pkce_verifier    text not null,
  nonce            text not null,
  created_at       timestamptz not null default now(),
  expires_at       timestamptz not null default now() + interval '1 hour',
  invitation_id    uuid references invitation(id),   -- signing up (or in) to accept a school invitation
  completed_at     timestamptz
);

-- A teacher-made class gets a join code pupils can type (unique per school).
create index if not exists class_join_code on class (join_code) where join_code is not null;
