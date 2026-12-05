-- School data agreements, school verification and approved apps
-- (Leroy, Dec 5 2026). See docs/design/10-school-agreements.md.
--
-- A school group (the controller) signs a data agreement with mr-salih.org
-- (the processor). Without one in force, the school has no pupil features:
-- no pupil sign-in to apps, no class joins, no pupil cards. Staff can still
-- sign in to set the school up and to sign.

create table school_agreement (
  id                uuid primary key default gen_random_uuid(),
  group_id          uuid not null references "group"(id),
  version           text not null,                 -- legal/school-agreement.md front matter version
  is_interim        boolean not null default false, -- recorded before the real agreement text existed
  method            text not null check (method in ('online','recorded')),
  signer_account_id uuid references account(id),
  signer_person_id  uuid references person(id),
  signer_name       text not null,                 -- as signed; never leaves UMS through the admin API
  signer_role       text not null,                 -- e.g. Principal, School admin
  signed_at         timestamptz not null default now(),
  starts_at         timestamptz not null default now(),
  ended_at          timestamptz,                   -- set when the school or mr-salih.org ends it
                                                   -- (no fixed term: runs until ended, Leroy Dec 5)
  ended_by          uuid references account(id),
  ended_reason      text,
  recorded_by       uuid references account(id),   -- platform admin who recorded a signature made elsewhere
  ip                inet,
  note              text
);
create index school_agreement_group on school_agreement (group_id, signed_at desc);

-- Verification step: a contact address on the school's own email domain
-- confirms by link, then Leroy verifies (set_school_verification).
alter table school
  add column contact_email citext,
  add column contact_email_confirmed_at timestamptz;

create table school_email_check (
  id          uuid primary key default gen_random_uuid(),
  school_id   uuid not null references school(id) on delete cascade,
  email       citext not null,
  token_hash  text unique not null,
  created_by  uuid references account(id),
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  confirmed_at timestamptz
);

-- Approved apps: Leroy approves an app for schools, with what it is for and
-- the data it uses (the list a school admin can download).
alter table app
  add column approved boolean not null default false,
  add column purpose text,
  add column data_used text;
update app set approved = true where data_mode = 'school_agreement' and code not in ('ums','ums-admin');
update app set purpose = 'Lessons, assignments, marking and progress for the school''s classes.',
               data_used = 'Names, class lists, sign-in details, work handed in, marks and feedback, activity (sign-ins, starts, completions, scores).'
 where code = 'dino';
update app set purpose = 'Materials science games, homework and results for the school''s classes.',
               data_used = 'Names, class lists, sign-in details, game and homework results, activity (sign-ins, starts, completions, scores).'
 where code = 'material-shop';

-- Which approved apps each school has switched on.
create table school_app (
  school_id          uuid not null references school(id) on delete cascade,
  app_code           text not null references app(code),
  enabled            boolean not null default true,
  changed_by_account uuid references account(id),
  changed_at         timestamptz not null default now(),
  primary key (school_id, app_code)
);

-- Keep today's schools working: switch on every approved app their people
-- already use (BISAK: dino, and any app its staff signed in to).
insert into school_app (school_id, app_code)
select distinct m.school_id, x.app_code
  from membership m join person p on p.id = m.person_id
  join school s on s.id = m.school_id and not s.is_personal
  join app_access x on x.account_id = p.account_id and x.status = 'active'
  join app a on a.code = x.app_code and a.approved
 where m.status = 'active'
on conflict do nothing;

-- UMS's own signed-in pages (/account, /school/...) reuse the sign-up
-- Keycloak round trip with kind 'web'.
alter table signup_session drop constraint signup_session_kind_check;
alter table signup_session add constraint signup_session_kind_check check (kind in ('teacher','pupil','existing','web'));
alter table signup_session add column next_path text;

create table web_session (
  id_hash     text primary key,          -- sha256 of the cookie value
  account_id  uuid not null references account(id) on delete cascade,
  csrf        text not null,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  ip          inet
);
create index web_session_expires on web_session (expires_at);
