-- UMS core tables, following docs/design/01-data-model.md.
-- Testbed subset: identity, tenancy, roles, classes, guardians, invitations,
-- apps/plans/subscriptions, activity events and the audit log. Left for later:
-- school applications, consent, class transfers, exports, support access, outbox.

create extension if not exists citext;
create extension if not exists pgcrypto;

create table account (
  id               uuid primary key default gen_random_uuid(),
  keycloak_sub     uuid unique not null,
  email            citext unique,
  username         citext unique,
  display_name     text,
  birth_year_month date,
  country_code     char(2),
  locale           text not null default 'en',
  status           text not null default 'active'
                   check (status in ('active','pending_consent','suspended','deleted')),
  is_platform_admin boolean not null default false,
  last_login_at    timestamptz,
  created_at       timestamptz not null default now(),
  check (email is not null or username is not null)
);

create table "group" (
  id            uuid primary key default gen_random_uuid(),
  kind          text not null check (kind in ('organisation','school','solo_teacher','personal')),
  name          text not null,
  name_i18n     jsonb not null default '{}',
  country_code  char(2) not null,
  default_locale text not null default 'en',
  timezone      text not null default 'Asia/Riyadh',
  status        text not null default 'active'
                check (status in ('active','cancelled','pending_deletion','deleted')),
  cancelled_at  timestamptz,
  delete_after  timestamptz,
  created_by_account uuid references account(id),
  created_at    timestamptz not null default now()
);

create table person (
  id            uuid primary key default gen_random_uuid(),
  account_id    uuid not null references account(id),
  group_id      uuid not null references "group"(id),
  given_name    text,
  family_name   text,
  name_i18n     jsonb not null default '{}',
  external_ref  text,
  status        text not null default 'active'
                check (status in ('active','left','pending_deletion')),
  left_at       timestamptz,
  delete_after  timestamptz,
  previous_person_id uuid references person(id),
  created_at    timestamptz not null default now(),
  unique (account_id, group_id)
);

create table group_role (
  person_id  uuid references person(id),
  role       text check (role in ('owner','admin','billing')),
  primary key (person_id, role)
);

create table school (
  id              uuid primary key default gen_random_uuid(),
  group_id        uuid not null references "group"(id),
  name            text not null,
  name_i18n       jsonb not null default '{}',
  short_code      text unique not null,
  is_personal     boolean not null default false,
  website         text,
  email_domain    citext,
  country_code    char(2) not null,
  city            text,
  week_days       text[] not null default '{sunday,monday,tuesday,wednesday,thursday}',
  verification    text not null default 'unverified'
                  check (verification in ('unverified','verified','rejected')),
  verified_by     uuid references account(id),
  verified_at     timestamptz,
  join_policy     text not null default 'approval' check (join_policy in ('approval','invite_only')),
  status          text not null default 'active' check (status in ('active','archived'))
);

create table school_sign_in_method (
  school_id   uuid references school(id),
  method      text check (method in ('email_password','pupil_pin','google','microsoft')),
  enabled     boolean not null default false,
  restrict_to text,
  primary key (school_id, method)
);

create table membership (
  id           uuid primary key default gen_random_uuid(),
  person_id    uuid not null references person(id),
  school_id    uuid not null references school(id),
  role         text not null check (role in ('school_admin','teacher','technician','pupil')),
  status       text not null default 'pending'
               check (status in ('pending','invited','active','suspended','left','rejected')),
  year_group   smallint,
  pupil_code   citext,           -- pupil ID for PIN logins, unique per school
  requested_at timestamptz,
  decided_by   uuid references person(id),
  decided_at   timestamptz,
  started_at   timestamptz,
  ended_at     timestamptz
);
create unique index membership_one_live on membership (person_id, school_id, role)
  where status in ('pending','invited','active','suspended');
create unique index membership_pupil_code on membership (school_id, pupil_code) where pupil_code is not null;

create table class (
  id             uuid primary key default gen_random_uuid(),
  school_id      uuid not null references school(id),
  group_id       uuid not null references "group"(id),
  name           text not null,
  code           text,
  subject        text,
  year_group     smallint,
  academic_year  smallint,
  join_code      text,
  join_policy    text not null default 'approval' check (join_policy in ('open','approval','closed')),
  status         text not null default 'active' check (status in ('active','archived')),
  created_by     uuid references person(id),
  unique (school_id, code),
  unique (school_id, join_code)
);

create table class_member (
  class_id   uuid references class(id),
  person_id  uuid references person(id),
  role       text check (role in ('teacher','pupil')),
  status     text not null default 'active' check (status in ('pending','active','left')),
  joined_at  timestamptz default now(),
  left_at    timestamptz,
  added_by   uuid references person(id),
  primary key (class_id, person_id, role)
);

create table guardianship (
  id                 uuid primary key default gen_random_uuid(),
  guardian_person_id uuid not null references person(id),
  pupil_person_id    uuid not null references person(id),
  relationship       text not null check (relationship in ('mother','father','guardian','other')),
  has_parental_responsibility boolean not null default true,
  can_view_progress  boolean not null default true,
  receives_reports   boolean not null default true,
  is_primary_contact boolean not null default false,
  status             text not null default 'pending' check (status in ('pending','active','revoked')),
  confirmed_by       uuid references person(id),
  confirmed_at       timestamptz,
  unique (guardian_person_id, pupil_person_id),
  check (guardian_person_id <> pupil_person_id)
);

create table invitation (
  id            uuid primary key default gen_random_uuid(),
  group_id      uuid not null references "group"(id),
  school_id     uuid references school(id),
  class_id      uuid references class(id),
  pupil_person_id uuid references person(id),
  role          text not null check (role in ('school_admin','teacher','technician','pupil','guardian','group_admin')),
  relationship  text,
  email         citext not null,
  token_hash    text unique not null,
  invited_by    uuid references person(id),       -- null when made by an import
  source        text,                             -- 'dino-import' etc.
  sent_at       timestamptz,                      -- null = not sent (open question 8)
  expires_at    timestamptz not null,
  accepted_at   timestamptz,
  accepted_person_id uuid references person(id),
  revoked_at    timestamptz
);
create unique index invitation_guardian_once on invitation (pupil_person_id, email)
  where role = 'guardian' and revoked_at is null;

-- Same-group rules from the design, as triggers.
create function check_same_group() returns trigger language plpgsql as $$
begin
  if tg_table_name = 'membership' then
    if (select group_id from person where id = new.person_id) <> (select group_id from school where id = new.school_id) then
      raise exception 'membership: person and school are in different groups';
    end if;
  elsif tg_table_name = 'guardianship' then
    if (select group_id from person where id = new.guardian_person_id) <> (select group_id from person where id = new.pupil_person_id) then
      raise exception 'guardianship: guardian and pupil are in different groups';
    end if;
  elsif tg_table_name = 'class_member' then
    if (select group_id from person where id = new.person_id) <> (select group_id from class where id = new.class_id) then
      raise exception 'class_member: person and class are in different groups';
    end if;
  end if;
  return new;
end $$;
create trigger membership_same_group before insert or update on membership for each row execute function check_same_group();
create trigger guardianship_same_group before insert or update on guardianship for each row execute function check_same_group();
create trigger class_member_same_group before insert or update on class_member for each row execute function check_same_group();

create table app (
  code                text primary key,
  name                text not null,
  keycloak_client_id  text not null,
  webhook_url         text,
  webhook_secret_ref  text,
  status              text not null default 'active'
);

create table plan (
  code        text primary key,
  name        text not null,
  name_i18n   jsonb not null default '{}',
  tier        text not null check (tier in ('free','paid')),
  is_default  boolean not null default false,
  active      boolean not null default true
);

create table plan_feature (
  plan_code    text references plan(code),
  app_code     text references app(code),
  feature_key  text,
  value        jsonb not null,
  primary key (plan_code, app_code, feature_key)
);

create table subscription (
  id           uuid primary key default gen_random_uuid(),
  group_id     uuid not null references "group"(id),
  plan_code    text not null references plan(code),
  status       text not null check (status in ('active','past_due','cancelled','expired')),
  starts_at    timestamptz not null default now(),
  ends_at      timestamptz,
  billing_ref  text,
  created_by   uuid references account(id)
);
create unique index subscription_one_active on subscription (group_id) where status = 'active';

create table activity_event (
  id              bigint generated always as identity,
  app_code        text not null,
  idempotency_key text not null,
  group_id        uuid not null,
  school_id       uuid,
  class_id        uuid,
  person_id       uuid not null,
  event_type      text not null check (event_type in
                  ('login','session_started','activity_started','activity_completed','score_recorded')),
  occurred_at     timestamptz not null,
  received_at     timestamptz not null default now(),
  object_type     text,
  object_ref      text,
  object_title    text,
  score           numeric,
  max_score       numeric,
  duration_seconds integer,
  primary key (occurred_at, id),
  unique (app_code, idempotency_key, occurred_at)
) partition by range (occurred_at);
create table activity_event_default partition of activity_event default;

create table audit_log (
  id                bigint generated always as identity primary key,
  occurred_at       timestamptz not null default now(),
  actor_account_id  uuid,
  actor_person_id   uuid,
  capacity          text,
  via_app           text,
  group_id          uuid,
  action            text not null,
  target_type       text,
  target_id         uuid,
  before            jsonb,
  after             jsonb,
  ip                inet,
  outcome           text not null check (outcome in ('ok','refused','error'))
);

-- Testbed only: a record of each DINO import run.
create table import_run (
  id          bigint generated always as identity primary key,
  source      text not null,
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  dry_run     boolean not null,
  counts      jsonb not null default '{}',
  warnings    jsonb not null default '[]'
);

insert into app (code, name, keycloak_client_id) values
  ('ums', 'UMS', 'ums-backend'),
  ('dino', 'DINO', 'dino-lite');
insert into plan (code, name, tier, is_default) values
  ('free', 'Free', 'free', true),
  ('school', 'School', 'paid', false);
insert into plan_feature (plan_code, app_code, feature_key, value) values
  ('free', 'dino', 'max_classes', '3'),
  ('free', 'dino', 'ai_marking', 'false'),
  ('school', 'dino', 'max_classes', 'null'),
  ('school', 'dino', 'ai_marking', 'true');
