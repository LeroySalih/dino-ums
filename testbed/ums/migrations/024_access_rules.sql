-- Pupil data access rules (Leroy, Dec 17 2026; spec "UMS pupil data access
-- rules", src/access.js). UMS decides who may do what to each of a pupil's
-- fields, per school, and an app only gets what the school approved for it.
--
--   pupil_field        the pupil fields UMS holds (the same for every school)
--   field_group        named sets of fields, per school (basic, academic,
--                      sensitive to start; a school may add its own)
--   access_rule        role + which pupils + field group + actions, per school.
--                      Deny by default: no rule, no access. A field in no
--                      group can't be reached by any rule.
--   app_scope          what an app asks for (field groups and actions)
--   school_app_scope   what a school approved for that app; never more than
--                      the app asked for
--   school.access_rules  off (today's behaviour), shadow (work out the new
--                      answer, log where it differs, return today's) or on.
--                      Every school starts off.

alter table school add column access_rules text not null default 'off'
  check (access_rules in ('off','shadow','on'));

create table pupil_field (
  key       text primary key check (key ~ '^[a-z][a-z0-9_]{0,39}$'),
  label     text not null,
  position  int not null,
  -- Sealed by UMS before saving (src/fieldcrypt.js). Only encrypted fields
  -- may go in a school's sensitive group. None yet (Leroy, Dec 17 2026: no
  -- sensitive fields until an app needs one; encryption is ready for them).
  -- Then (Leroy, Dec 17 2026): "On Learning Support Plan" is the first.
  encrypted boolean not null default false,
  -- text, or yes_no (true / false / null in the API)
  kind      text not null default 'text' check (kind in ('text','yes_no'))
);
-- The pupil fields UMS has today (what a class roster returns).
-- family_initial is worked out from family_name (Leroy, Dec 17 2026: by
-- default everybody sees only a class, a first name and an initial).
insert into pupil_field (key, label, position) values
  ('given_name', 'First name', 1),
  ('family_initial', 'Family name initial', 2),
  ('family_name', 'Family name', 3),
  ('email', 'Email', 4),
  ('username', 'Username', 5),
  ('pupil_code', 'Pupil ID', 6);
insert into pupil_field (key, label, position, encrypted, kind) values
  ('learning_support_plan', 'On Learning Support Plan', 7, true, 'yes_no');

-- Values of pupil fields that have no column elsewhere (the encrypted ones),
-- one row per pupil and field. Encrypted values are sealed by UMS
-- (src/fieldcrypt.js); the database never sees them in the clear.
create table pupil_detail (
  person_id   uuid not null references person(id) on delete cascade,
  field_key   text not null references pupil_field(key),
  value       text not null,
  updated_at  timestamptz not null default now(),
  updated_by  uuid references person(id) on delete set null,
  primary key (person_id, field_key)
);

create table field_group (
  school_id  uuid not null references school(id) on delete cascade,
  key        text not null check (key ~ '^[a-z][a-z0-9_]{0,39}$'),
  label      text not null check (length(btrim(label)) between 1 and 60),
  standard   boolean not null default false,
  primary key (school_id, key)
);

create table field_group_field (
  school_id  uuid not null,
  group_key  text not null,
  field_key  text not null references pupil_field(key),
  primary key (school_id, group_key, field_key),
  foreign key (school_id, group_key) references field_group(school_id, key) on delete cascade
);

create table access_rule (
  id         uuid primary key default gen_random_uuid(),
  school_id  uuid not null,
  role       text not null,
  -- Which pupils: own_classes = pupils in classes the person is in; school =
  -- every pupil at the school.
  reach      text not null check (reach in ('own_classes','school')),
  group_key  text not null,
  actions    text[] not null check (cardinality(actions) > 0 and actions <@ array['create','read','update','delete']),
  created_at timestamptz not null default now(),
  unique (school_id, role, reach, group_key),
  foreign key (school_id, role) references school_role(school_id, role) on delete cascade,
  foreign key (school_id, group_key) references field_group(school_id, key) on delete cascade
);

create table app_scope (
  app_code     text not null references app(code) on delete cascade,
  group_key    text not null check (group_key ~ '^[a-z][a-z0-9_]{0,39}$'),
  actions      text[] not null check (cardinality(actions) > 0 and actions <@ array['create','read','update','delete']),
  requested_at timestamptz not null default now(),
  primary key (app_code, group_key)
);

create table school_app_scope (
  school_id           uuid not null,
  app_code            text not null references app(code) on delete cascade,
  group_key           text not null,
  actions             text[] not null check (cardinality(actions) > 0 and actions <@ array['create','read','update','delete']),
  approved_by_account uuid references account(id),
  approved_at         timestamptz not null default now(),
  primary key (school_id, app_code, group_key),
  foreign key (school_id, group_key) references field_group(school_id, key) on delete cascade
);

-- The defaults a school starts from. Basic is a first name and a family
-- initial only (Leroy, Dec 17 2026: "everybody should just have a class, a
-- first name, and an initial"). Full names and sign-in details sit in
-- identity, which no default rule gives anyone; a school can add one.
-- Usernames are in sign_in, which teachers read for their own classes so
-- they can help pupils sign in (Leroy, Dec 17 2026).
create function access_defaults(sid uuid) returns void language plpgsql as $$
begin
  insert into field_group (school_id, key, label, standard) values
    (sid, 'basic', 'Basic', true), (sid, 'sign_in', 'Sign-in', true), (sid, 'identity', 'Full name and contact', true),
    (sid, 'academic', 'Academic', true), (sid, 'sensitive', 'Sensitive', true)
  on conflict do nothing;
  insert into field_group_field (school_id, group_key, field_key)
    select sid, 'basic', f.key from pupil_field f where f.key in ('given_name','family_initial')
  on conflict do nothing;
  insert into field_group_field (school_id, group_key, field_key)
    select sid, 'sign_in', f.key from pupil_field f where f.key in ('username')
  on conflict do nothing;
  insert into field_group_field (school_id, group_key, field_key)
    select sid, 'identity', f.key from pupil_field f where f.key in ('family_name','email','pupil_code')
  on conflict do nothing;
  insert into field_group_field (school_id, group_key, field_key)
    select sid, 'sensitive', f.key from pupil_field f where f.key in ('learning_support_plan')
  on conflict do nothing;
  insert into access_rule (school_id, role, reach, group_key, actions)
    select sid, r.role, r.reach, r.group_key, r.actions
      from (values
        ('teacher', 'own_classes', 'basic', array['read']),
        ('teacher', 'own_classes', 'sign_in', array['read']),
        ('teacher', 'own_classes', 'academic', array['read']),
        ('school_admin', 'school', 'basic', array['create','read','update','delete']),
        ('school_admin', 'school', 'academic', array['create','read','update','delete']),
        ('school_admin', 'school', 'sensitive', array['create','read','update','delete'])
      ) as r(role, reach, group_key, actions)
     where exists (select 1 from school_role sr where sr.school_id = sid and sr.role = r.role)
  on conflict do nothing;
end $$;

select access_defaults(id) from school;

-- A new school gets the defaults. Named so it runs after
-- school_role_defaults (triggers run in name order), since rules name roles.
create function access_defaults_trigger() returns trigger language plpgsql as $$
begin
  perform access_defaults(new.id);
  return new;
end $$;
create trigger zz_access_defaults after insert on school
  for each row execute function access_defaults_trigger();

-- Apps already using UMS ask for, and are approved for, reading basic and
-- sign_in fields where their school has switched them on.
insert into app_scope (app_code, group_key, actions)
  select a.code, g.key, array['read'] from app a cross join (values ('basic'), ('sign_in')) as g(key)
   where a.data_mode = 'school_agreement' and a.code not in ('ums','ums-admin')
on conflict do nothing;
insert into school_app_scope (school_id, app_code, group_key, actions)
  select sa.school_id, sa.app_code, x.group_key, array['read'] from school_app sa
    join app_scope x on x.app_code = sa.app_code and x.group_key in ('basic','sign_in')
   where sa.enabled
on conflict do nothing;
