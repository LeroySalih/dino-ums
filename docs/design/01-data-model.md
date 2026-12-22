# Data model

PostgreSQL 16, one database, hosted in KSA. DINO already uses plain `pg`, so
the same stack keeps operations familiar. All ids are `uuid` unless noted.
All timestamps are `timestamptz`, stored in UTC.

The DDL below is a sketch for review: names, keys and the constraints that
carry a business rule. Indexes, `created_at`/`updated_at` columns and most
`NOT NULL`s are left out unless they matter.

```
account ──< person >── group ──< school ──< class
              │                    │          │
              ├──< membership >────┘          │
              ├──< class_member >─────────────┘
              ├──< guardianship (guardian → pupil, same group)
              └──< group_role (owner, admin, billing)
group ──< subscription >── plan ──< plan_feature
group ──< entitlement_grant
person ──< activity_event
```

## 1. Identity

### account

One per human, global. Credentials live in Keycloak; this row mirrors what
UMS needs and never holds a password.

```sql
create table account (
  id               uuid primary key,
  keycloak_sub     uuid unique not null,     -- Keycloak user id
  email            citext unique,            -- null for username+PIN pupils
  username         citext unique,            -- set for teacher-made pupil logins
  display_name     text,                     -- the account's own default name
  country_code     char(2),                  -- ISO 3166-1
  locale           text not null default 'en',
  status           text not null default 'active'
                   check (status in ('active','pending_consent','suspended','deleted')),
  is_platform_admin boolean not null default false,  -- Leroy
  last_login_at    timestamptz,
  check (email is not null or username is not null)
);
```

- Names that schools see live on `person`, not here, so each group controls
  its own record and deleting a group's data does not touch other groups.
- **No birth year, month or date of birth** (GDPR design rule 2, Leroy, Dec 20
  2026; migration 025 dropped `birth_year_month`). Apps ask for a year group
  instead. A self sign-up age check (where an installation allows it, see
  13-installations.md) checks an age without storing it.

### person

One account inside one group. **Apps key everything on `person.id`.**

```sql
create table person (
  id            uuid primary key,
  account_id    uuid not null references account(id),
  group_id      uuid not null references "group"(id),
  given_name    text,
  family_name   text,
  name_i18n     jsonb not null default '{}',  -- {"ar": {"given": "...", "family": "..."}}
  external_ref  text,                          -- the school's MIS id, if any
  status        text not null default 'active'
                check (status in ('active','left','pending_deletion')),
  left_at       timestamptz,
  delete_after  timestamptz,                   -- left_at + 90 days
  previous_person_id uuid references person(id), -- set when history was carried over (see class transfer)
  unique (account_id, group_id)
);
```

## 2. Tenancy

### group

```sql
create table "group" (
  id            uuid primary key,
  kind          text not null check (kind in ('organisation','school','solo_teacher','personal')),
  name          text not null,
  name_i18n     jsonb not null default '{}',
  country_code  char(2) not null,
  default_locale text not null default 'en',
  timezone      text not null default 'Asia/Riyadh',
  status        text not null default 'active'
                check (status in ('active','cancelled','pending_deletion','deleted')),
  cancelled_at  timestamptz,
  delete_after  timestamptz,                   -- cancelled_at + 90 days
  created_by_account uuid references account(id)
);
```

- `school`: a standalone school (group of one school).
- `organisation`: several schools under one group (a trust or chain).
- `solo_teacher` and `personal` are **retired** (Leroy, Dec 5, 2026: no
  personal data outside schools; see 08-sign-up.md). No new ones are made;
  `scripts/cleanup-unverified.js` removes the leftovers. What they were:
- `solo_teacher`: a teacher who self-served. Has one hidden "personal
  school" row so classes always hang off a school.
- `personal`: a self-signed-up pupil's own space. No school, no classes.

### group_role

Roles that apply to the whole group rather than one school.

```sql
create table group_role (
  person_id  uuid references person(id),
  role       text check (role in ('owner','admin','billing')),
  primary key (person_id, role)
);
```

### school

```sql
create table school (
  id              uuid primary key,
  group_id        uuid not null references "group"(id),
  name            text not null,
  name_i18n       jsonb not null default '{}',
  short_code      text unique not null,        -- e.g. 'westfield'; used in pupil logins
  is_personal     boolean not null default false,  -- a solo teacher's hidden school
  website         text,
  email_domain    citext,                      -- verified domain, e.g. westfield.sch.sa
  country_code    char(2) not null,
  city            text,
  week_days       text[] not null default '{sunday,monday,tuesday,wednesday,thursday}',
  verification    text not null default 'unverified'
                  check (verification in ('unverified','verified','rejected')),
  verified_by     uuid references account(id),
  verified_at     timestamptz,
  join_policy     text not null default 'approval'
                  check (join_policy in ('approval','invite_only')),
  status          text not null default 'active' check (status in ('active','archived'))
);
```

### school_application

A request to create a real (non-personal) school. Leroy approves by hand.

```sql
create table school_application (
  id                 uuid primary key,
  applicant_account  uuid not null references account(id),
  proposed_name      text not null,
  website            text not null,
  contact_email      citext not null,          -- must be on the website's domain
  email_verified_at  timestamptz,
  country_code       char(2) not null,
  city               text,
  duplicate_candidates jsonb not null default '[]', -- school ids shown to the applicant
  applicant_note     text,
  status             text not null default 'pending'
                     check (status in ('pending','approved','rejected','withdrawn')),
  reviewed_by        uuid references account(id),
  reviewed_at        timestamptz,
  review_note        text,
  created_school_id  uuid references school(id)
);
```

Duplicate suggestions use `pg_trgm` similarity on name, plus exact matches on
`email_domain` and on the website's host.

### school_sign_in_method

Which sign-in methods a school allows (Kerf already needs this, see
[05-app-fit-kerf.md](05-app-fit-kerf.md)).

```sql
create table school_sign_in_method (
  school_id   uuid references school(id),
  method      text check (method in ('email_password','pupil_pin','google','microsoft')),
  enabled     boolean not null default false,
  restrict_to text,          -- Google Workspace domain or Microsoft tenant id
  primary key (school_id, method)
);
```

## 3. Roles inside a school

### school_role

```sql
create table school_role (
  school_id   uuid not null references school(id) on delete cascade,
  role        text not null check (role in ('school_admin','teacher','year_leader','technician','librarian','pupil')
                                   or role ~ '^custom_[a-z0-9_]{1,40}$'),
  label       text,          -- the school's own name; null = the standard name
  archived_at timestamptz,
  added_at    timestamptz not null default now(),
  primary key (school_id, role)
);
```

The roles each school has (Leroy, Dec 14-15 2026; migration 023, `src/schoolroles.js`). A new
school starts with the five standard roles. At school level (site admin Roles tab, the school
admin's school page, or the connector) a role can be:

- **added**: a role of the school's own, key `custom_<name>`, a staff role with no classes;
  its token cap is `{ r: key, school, name }`;
- **renamed**: `label` changes, the key (and the token's `r`) never does;
- **archived**: every live membership in that role at the school ends, those people leave the
  classes it gave them, and open invitations for it are withdrawn. `school_admin` can't be
  archived, and roles are never deleted;
- **restored**: in use again, given back to no one.

Triggers refuse a live membership or an invitation in a role the school doesn't use.
`school_role_label(school_id, role)` gives the name to show.

### membership

```sql
create table membership (
  id           uuid primary key,
  person_id    uuid not null references person(id),
  school_id    uuid not null references school(id),
  role         text not null check (role in ('school_admin','teacher','year_leader','technician','librarian','pupil')),
  status       text not null default 'pending'
               check (status in ('pending','invited','active','suspended','left','rejected')),
  year_group   smallint,                       -- pupils only
  requested_at timestamptz,
  decided_by   uuid references person(id),
  decided_at   timestamptz,
  started_at   timestamptz,
  ended_at     timestamptz
);
create unique index membership_one_live
  on membership (person_id, school_id, role)
  where status in ('pending','invited','active','suspended');
```

A trigger checks that `person.group_id = school.group_id`.

A teacher who wants to "see a lesson as a pupil" does not get a pupil
membership (DINO does this today with a second role); that becomes an app
feature ("preview as pupil").

### class

```sql
create table class (
  id             uuid primary key,
  school_id      uuid not null references school(id),
  group_id       uuid not null references "group"(id),   -- denormalised for scoping
  name           text not null,                          -- e.g. '7A Design & Technology'
  code           text,                                   -- e.g. '25-7A-DT' (DINO's id today)
  subject        text,                                   -- free text label; curricula stay in apps
  year_group     smallint,
  academic_year  smallint,                               -- start year, 2025 = 2025/26
  join_code      text,
  join_policy    text not null default 'approval'
                 check (join_policy in ('open','approval','closed')),
  status         text not null default 'active' check (status in ('active','archived')),
  created_by     uuid references person(id),
  unique (school_id, code),
  unique (school_id, join_code)
);
```

### class_member

```sql
create table class_member (
  class_id   uuid references class(id),
  person_id  uuid references person(id),
  role       text check (role in ('teacher','pupil')),
  status     text not null default 'active' check (status in ('pending','active','left')),
  joined_at  timestamptz,
  left_at    timestamptz,
  added_by   uuid references person(id),
  primary key (class_id, person_id, role)
);
```

DINO's `group_membership` does not record why someone is in a class, which is
why it needs `isPupilRoleSet`. Here the role is on the row.

### guardianship

```sql
create table guardianship (
  id                 uuid primary key,
  guardian_person_id uuid not null references person(id),
  pupil_person_id    uuid not null references person(id),
  relationship       text not null check (relationship in ('mother','father','guardian','other')),
  has_parental_responsibility boolean not null default true,
  can_view_progress  boolean not null default true,
  receives_reports   boolean not null default true,
  is_primary_contact boolean not null default false,
  status             text not null default 'pending'
                     check (status in ('pending','active','revoked')),
  confirmed_by       uuid references person(id),   -- school staff who confirmed the link
  confirmed_at       timestamptz,
  unique (guardian_person_id, pupil_person_id),
  check (guardian_person_id <> pupil_person_id)
);
```

A trigger checks both persons are in the same group.

### invitation

```sql
create table invitation (
  id            uuid primary key,
  group_id      uuid not null references "group"(id),
  school_id     uuid references school(id),
  class_id      uuid references class(id),
  pupil_person_id uuid references person(id),  -- for guardian invitations
  role          text not null check (role in ('school_admin','teacher','year_leader','technician','librarian','pupil','guardian','group_admin')),
  email         citext not null,
  token_hash    text unique not null,
  invited_by    uuid not null references person(id),
  expires_at    timestamptz not null,           -- 7 days
  accepted_at   timestamptz,
  accepted_person_id uuid references person(id),
  revoked_at    timestamptz
);
```

### class_transfer

A solo teacher moving classes into a real school (or any class moving between
groups). The teacher picks the classes; the target school's admin accepts.

```sql
create table class_transfer (
  id               uuid primary key,
  from_group_id    uuid not null references "group"(id),
  to_school_id     uuid not null references school(id),
  class_ids        uuid[] not null,
  requested_by     uuid not null references person(id),
  status           text not null default 'pending'
                   check (status in ('pending','accepted','rejected','cancelled','completed')),
  decided_by       uuid references person(id),
  decided_at       timestamptz,
  completed_at     timestamptz,
  person_map       jsonb                          -- {old_person_id: new_person_id}, filled on completion
);
```

On completion each pupil in a moved class gets a person in the target group.
If the pupil was only in moved classes, their old person row is **moved**
(`group_id` changes, id kept), so apps need do nothing. If they were also in a
class that stays, a new person is created with `previous_person_id` set, and
apps get a `class.transferred` webhook with `person_map` to re-key that class's
history. (Open question 1 asks whether that second case is worth supporting.)

## 4. Pupil self-signup and consent

> Not built. Whether an installation allows self sign-up at all, and from what
> age, is now an installation switch (13-installations.md), not a row per
> country. The table below was made in migration 007 and is unused.

### country_consent_rule

```sql
create table country_consent_rule (
  country_code     char(2) primary key,
  min_signup_age   smallint not null,      -- below this, no self-signup at all
  consent_age      smallint not null,      -- below this, a parent must consent
  consent_method   text not null check (consent_method in ('parent_email','school_only','none')),
  notes            text,
  updated_by       uuid references account(id),
  updated_at       timestamptz not null default now()
);
-- '*' row is not allowed by char(2); the service treats a missing country as the strictest rule.
```

### consent_record

```sql
create table consent_record (
  id                 uuid primary key,
  subject_account_id uuid not null references account(id),
  method             text not null,
  guardian_email     citext,
  guardian_account_id uuid references account(id),
  policy_version     text not null,
  status             text not null default 'requested'
                     check (status in ('requested','granted','refused','withdrawn','expired')),
  requested_at       timestamptz not null default now(),
  decided_at         timestamptz,
  evidence           jsonb not null default '{}'   -- ip, user agent, token id; no free text
);
```

An account under the consent age stays `pending_consent` and cannot use apps
until a `granted` record exists.

## 5. Apps, plans and entitlements

### app

```sql
create table app (
  code                text primary key,         -- 'dino', later 'kerf'
  name                text not null,
  keycloak_client_id  text not null,
  webhook_url         text,
  webhook_secret_ref  text,                     -- name of the secret, never the secret
  status              text not null default 'active'
);
```

### plan and plan_feature

```sql
create table plan (
  code        text primary key,      -- 'free', 'school', 'organisation'
  name        text not null,
  name_i18n   jsonb not null default '{}',
  tier        text not null check (tier in ('free','paid')),
  is_default  boolean not null default false,   -- given to every new group
  active      boolean not null default true
);

create table plan_feature (
  plan_code    text references plan(code),
  app_code     text references app(code),
  feature_key  text,             -- 'max_classes', 'max_pupils_per_class', 'ai_marking', 'laser'
  value        jsonb not null,   -- true/false or a number; null number = unlimited
  primary key (plan_code, app_code, feature_key)
);
```

Feature keys are app-defined. UMS stores and serves them; UMS itself only
enforces the limits it owns (for example classes per group). An app enforces
its own (for example DINO's AI marking).

### subscription

```sql
create table subscription (
  id           uuid primary key,
  group_id     uuid not null references "group"(id),
  plan_code    text not null references plan(code),
  status       text not null check (status in ('active','past_due','cancelled','expired')),
  starts_at    timestamptz not null,
  ends_at      timestamptz,             -- null = no end (the free plan)
  billing_ref  text,                    -- invoice / PO number; payment is offline at first
  created_by   uuid references account(id)
);
-- at most one active subscription per group (exclusion constraint on group_id where status='active')
```

### entitlement_grant

Time-limited extras on top of the plan, set by Leroy (Kerf calls these
"grants" in its terms).

```sql
create table entitlement_grant (
  id          uuid primary key,
  group_id    uuid not null references "group"(id),
  app_code    text not null references app(code),
  feature_key text not null,
  value       jsonb not null,
  starts_at   timestamptz not null,
  ends_at     timestamptz,
  reason      text,
  granted_by  uuid references account(id)
);
```

A view `effective_entitlement(group_id, app_code, feature_key, value)` takes
the active subscription's plan features and lays live grants over them.

## 6. Activity history

Summary events sent by apps. Partitioned by month.

```sql
create table activity_event (
  id              bigint generated always as identity,
  app_code        text not null references app(code),
  idempotency_key text not null,              -- chosen by the app
  group_id        uuid not null,
  school_id       uuid,
  class_id        uuid,
  person_id       uuid not null,
  event_type      text not null check (event_type in
                  ('login','session_started','activity_started','activity_completed','score_recorded')),
  occurred_at     timestamptz not null,
  received_at     timestamptz not null default now(),
  object_type     text,                       -- 'lesson', 'unit', 'assessment' (app-defined)
  object_ref      text,                       -- the app's own id, opaque to UMS
  object_title    text,                       -- short display text; may be translated by the app
  score           numeric,
  max_score       numeric,
  duration_seconds integer,
  primary key (occurred_at, id),
  unique (app_code, idempotency_key, occurred_at)
) partition by range (occurred_at);
```

- Logins come from Keycloak's event listener with `app_code = 'ums'`.
- No free text from pupils, no names, no answers. Detail stays in the app.
- Deleting a person deletes their events.

## 7. Audit, exports, deletion, outbox

### audit_log

```sql
create table audit_log (
  id                bigint generated always as identity primary key,
  occurred_at       timestamptz not null default now(),
  actor_account_id  uuid,
  actor_person_id   uuid,
  capacity          text,           -- e.g. 'teacher:class:<uuid>', 'guardian:pupil:<uuid>', 'platform_admin'
  via_app           text,           -- 'ums-admin', 'dino', ...
  group_id          uuid,
  action            text not null,  -- 'membership.approve', 'class.create', 'person.delete', ...
  target_type       text,
  target_id         uuid,
  before            jsonb,
  after             jsonb,
  ip                inet,
  outcome           text not null check (outcome in ('ok','refused','error'))
);
```

Kept longer than the 90-day data window (proposed: 3 years; open question 4).
When a person is permanently deleted, their name and email are removed from
`before`/`after`; ids stay so the trail still reads.

### data_export

```sql
create table data_export (
  id            uuid primary key,
  scope         text not null check (scope in ('person','group')),
  person_id     uuid references person(id),
  group_id      uuid references "group"(id),
  requested_by  uuid not null references account(id),
  status        text not null check (status in ('queued','collecting','ready','expired','failed')),
  apps_pending  text[] not null default '{}',   -- apps still to send their part
  storage_key   text,                           -- object in KSA storage
  expires_at    timestamptz
);
```

An export asks each app for its part (webhook `export.requested`) and bundles
the replies with UMS's own data.

### support_access

Platform admin access to a group's data, only with the group's say-so.

```sql
create table support_access (
  id           uuid primary key,
  group_id     uuid not null references "group"(id),
  allowed_by   uuid not null references person(id),
  starts_at    timestamptz not null,
  ends_at      timestamptz not null,
  reason       text
);
```

### outbox

Webhooks to apps go through a transactional outbox so a change and its
notification commit together.

```sql
create table outbox (
  id           bigint generated always as identity primary key,
  app_code     text not null,
  event_type   text not null,       -- see 03-api.md, "Webhooks"
  payload      jsonb not null,
  created_at   timestamptz not null default now(),
  delivered_at timestamptz,
  attempts     integer not null default 0,
  next_try_at  timestamptz not null default now()
);
```

## 8. Retention jobs

A nightly job:

1. Persons with `delete_after < now()`: send `person.deleted` to every app,
   delete memberships, class rows, guardianships, activity events and the
   person row. Scrub the audit log as above. If the account has no persons
   left and is not an adult with an email login, delete the Keycloak user.
2. Groups with `delete_after < now()`: the same for every person in the
   group, then schools, classes and the group.

## 9. i18n

- Names a person types are stored as typed; `name_i18n` holds optional
  translations (`{"ar": ...}`).
- Every status, role and type is a code. Labels live in translation files in
  the admin UI, not in the database (plan names are the exception, via
  `name_i18n`, because they are shown on invoices).
- `citext` for emails and usernames; ICU collation `und-x-icu` for name
  sorting so Arabic and English sort sensibly.
- Locale is on the account (what the person reads) and the group (the default
  for its emails).
