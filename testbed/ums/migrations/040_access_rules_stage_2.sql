-- Pupil data access rules, stage 2 (Leroy, Dec 22 2026; src/access.js,
-- src/pupilfields.js, src/yearleaders.js; docs/design/12-access-rules.md).
--
--   1. Year leaders: a standard staff role, the years each one leads, and a
--      rule reach (year_group) for the pupils in those years.
--   2. Additional fields: a school's own pupil fields. Only a school admin adds
--      them, says why the school needs each one, and says which roles can
--      see it and which can change it. Values are always encrypted.
--   3. Adding a pupil and resetting a password or PIN go through the rules
--      too, with rules that keep what teachers and school admins do today.

-- --- 1. year leaders ---------------------------------------------------------

alter table school_role drop constraint school_role_role_check;
alter table school_role add constraint school_role_role_check
  check (role in ('school_admin','teacher','year_leader','technician','librarian','pupil') or role ~ '^custom_[a-z0-9_]{1,40}$');
alter table membership drop constraint membership_role_check;
alter table membership add constraint membership_role_check
  check (role in ('school_admin','teacher','year_leader','technician','librarian','pupil') or role ~ '^custom_[a-z0-9_]{1,40}$');
alter table invitation drop constraint invitation_role_check;
alter table invitation add constraint invitation_role_check
  check (role in ('school_admin','teacher','year_leader','technician','librarian','pupil','guardian','group_admin') or role ~ '^custom_[a-z0-9_]{1,40}$');

create or replace function school_role_label(sid uuid, r text) returns text language sql stable as $$
  select coalesce((select label from school_role where school_id = sid and role = r),
    case r when 'school_admin' then 'School admin' when 'teacher' then 'Teacher' when 'year_leader' then 'Year leader'
           when 'technician' then 'Technician' when 'librarian' then 'Librarian' when 'pupil' then 'Pupil' else r end)
$$;

create or replace function school_role_defaults() returns trigger language plpgsql as $$
begin
  insert into school_role (school_id, role)
    select new.id, r.role from unnest(array['school_admin','teacher','year_leader','technician','librarian','pupil']) as r(role)
  on conflict do nothing;
  return new;
end $$;
insert into school_role (school_id, role) select id, 'year_leader' from school on conflict do nothing;

create table staff_year (
  school_id  uuid not null references school(id) on delete cascade,
  person_id  uuid not null references person(id) on delete cascade,
  year_group smallint not null check (year_group between 0 and 14),
  added_by   uuid references person(id) on delete set null,
  added_at   timestamptz not null default now(),
  primary key (school_id, person_id, year_group)
);

-- Whoever stops being a year leader leads no years, whichever way the role
-- ended, so giving it back later never brings old years with it.
create function staff_year_ends() returns trigger language plpgsql as $$
begin
  if old.role = 'year_leader' and new.status in ('left','rejected') then
    delete from staff_year where school_id = old.school_id and person_id = old.person_id;
  end if;
  return new;
end $$;
create trigger staff_year_ends after update of status on membership
  for each row execute function staff_year_ends();

-- A pupil's year: the one on their membership, else the highest year of their
-- current classes at the school (as src/pupilnotice.js does).
create function pupil_year(sid uuid, pid uuid) returns int language sql stable as $$
  select coalesce(
    (select max(m.year_group) from membership m where m.school_id = sid and m.person_id = pid and m.role = 'pupil' and m.status = 'active'),
    (select max(c.year_group) from class_member cm join class c on c.id = cm.class_id
      where cm.person_id = pid and cm.role = 'pupil' and cm.status = 'active' and c.school_id = sid and c.status = 'active'))::int
$$;

alter table access_rule drop constraint access_rule_reach_check;
alter table access_rule add constraint access_rule_reach_check check (reach in ('own_classes','year_group','school'));
alter table access_rule add constraint access_rule_year_reach check (reach <> 'year_group' or role = 'year_leader');

-- --- 2. additional fields ------------------------------------------------------

alter table pupil_field drop constraint pupil_field_kind_check;
alter table pupil_field add constraint pupil_field_kind_check check (kind in ('text','yes_no','number'));
alter table pupil_field
  add column school_id  uuid references school(id) on delete cascade,  -- null = a standard field, the same for every school
  add column subject    text check (subject is null or length(btrim(subject)) between 1 and 60),
  add column purpose    text check (purpose is null or length(btrim(purpose)) between 1 and 200),
  -- A secure field reaches only apps the school approved for the sensitive
  -- group; other additional fields go with the additional group. Chosen when
  -- the field is added (Leroy, Dec 22 2026). Both kinds are encrypted.
  add column secure     boolean not null default false,
  add column created_by uuid references person(id) on delete set null,
  add column created_at timestamptz not null default now(),
  add constraint pupil_field_own check (
    (school_id is null and key !~ '^own_' and subject is null and not secure)
    or (school_id is not null and key ~ '^own_[0-9a-f]{12}$' and encrypted and purpose is not null));
create unique index pupil_field_own_label on pupil_field (school_id, lower(label)) where school_id is not null;

-- Removing an additional field removes every value of it.
alter table pupil_detail drop constraint pupil_detail_field_key_fkey;
alter table pupil_detail add constraint pupil_detail_field_key_fkey foreign key (field_key) references pupil_field(key) on delete cascade;

-- Who may see and change each additional field: a matrix of fields by roles
-- (Leroy, Dec 22 2026). No row = no access, a row = see, can_write = change too. Which pupils follows
-- from the role: a teacher's own classes, a year leader's years, the whole
-- school for other staff, a pupil's own record, a parent's linked children.
-- Pupils and parents (role guardian, who have no membership) can only see.
create table pupil_field_role (
  field_key text not null references pupil_field(key) on delete cascade,
  role      text not null,
  can_write boolean not null default false,
  primary key (field_key, role),
  check (not can_write or role not in ('pupil','guardian'))
);

-- --- 3. defaults -----------------------------------------------------------------

-- As migration 024, plus: year leaders, the additional group (what an app asks
-- for to use additional fields; it never holds fields or rules of its own),
-- teachers adding pupils (create on basic) and password and PIN resets (update
-- on sign_in).
create or replace function access_defaults(sid uuid) returns void language plpgsql as $$
begin
  insert into field_group (school_id, key, label, standard) values
    (sid, 'basic', 'Basic', true), (sid, 'sign_in', 'Sign-in', true), (sid, 'identity', 'Full name and contact', true),
    (sid, 'academic', 'Academic', true), (sid, 'sensitive', 'Sensitive', true), (sid, 'additional', 'Additional fields', true)
  on conflict do nothing;
  insert into field_group_field (school_id, group_key, field_key)
    select sid, g.group_key, g.field_key from (values
      ('basic','given_name'), ('basic','family_initial'), ('sign_in','username'), ('identity','family_name'), ('identity','email'),
      ('identity','pupil_code'), ('sensitive','learning_support_plan')) as g(group_key, field_key)
  on conflict do nothing;
  insert into access_rule (school_id, role, reach, group_key, actions)
    select sid, r.role, r.reach, r.group_key, r.actions
      from (values
        ('teacher', 'own_classes', 'basic', array['create','read']),
        ('teacher', 'own_classes', 'sign_in', array['read','update']),
        ('teacher', 'own_classes', 'academic', array['read']),
        ('year_leader', 'year_group', 'basic', array['read']),
        ('year_leader', 'year_group', 'sign_in', array['read']),
        ('year_leader', 'year_group', 'academic', array['read']),
        ('school_admin', 'school', 'basic', array['create','read','update','delete']),
        ('school_admin', 'school', 'sign_in', array['update']),
        ('school_admin', 'school', 'academic', array['create','read','update','delete']),
        ('school_admin', 'school', 'sensitive', array['create','read','update','delete'])
      ) as r(role, reach, group_key, actions)
     where exists (select 1 from school_role sr where sr.school_id = sid and sr.role = r.role)
  on conflict do nothing;
end $$;

-- Schools that already exist: only what is new. Rules a school has changed or
-- removed stay as they are, apart from the two actions that UMS allowed
-- without a rule until now.
insert into field_group (school_id, key, label, standard) select id, 'additional', 'Additional fields', true from school on conflict do nothing;
insert into access_rule (school_id, role, reach, group_key, actions)
  select s.id, 'year_leader', 'year_group', g.key, array['read'] from school s cross join (values ('basic'), ('sign_in'), ('academic')) as g(key)
on conflict do nothing;
insert into access_rule (school_id, role, reach, group_key, actions)
  select id, 'school_admin', 'school', 'sign_in', array['update'] from school on conflict do nothing;
create function pg_temp.with_action(list text[], extra text) returns text[] language sql as $$
  select array(select a from unnest(array['create','read','update','delete']) with ordinality as o(a, n) where a = any(list) or a = extra order by n)
$$;
update access_rule set actions = pg_temp.with_action(actions, 'create') where role = 'teacher' and reach = 'own_classes' and group_key = 'basic';
update access_rule set actions = pg_temp.with_action(actions, 'update')
 where group_key = 'sign_in' and ((role = 'teacher' and reach = 'own_classes') or (role = 'school_admin' and reach = 'school'));

-- The apps that add pupils and reset PINs or passwords today (DINO, The Materials Shop and Kerf) keep
-- doing so where a school has already approved them for the same details.
update app_scope set actions = pg_temp.with_action(actions, case group_key when 'basic' then 'create' else 'update' end)
 where app_code in ('dino','material-shop','kerf-sabre') and group_key in ('basic','sign_in');
update school_app_scope set actions = pg_temp.with_action(actions, case group_key when 'basic' then 'create' else 'update' end)
 where app_code in ('dino','material-shop','kerf-sabre') and group_key in ('basic','sign_in');

-- --- 4. row level security ---------------------------------------------------------
--
-- Leroy (Dec 22 2026): whatever a school admin sets, a parent can only ever
-- reach their own children's data; and no one reaches another school's. This is
-- the limit underneath the rules, in the database, and no setting widens it.
--
-- asViewer() in src/db.js runs a request with ums.viewer set to the person who
-- asks. person (names) and pupil_detail (pupils' other fields) then hold only:
--   - that person;
--   - pupils they are a linked, active guardian of, while the schools allow
--     parent access;
--   - people at a school where they are active staff.
-- Without ums.viewer (jobs, sign-up, site admin, UMS's own pages) nothing
-- changes. FORCE makes it hold for the tables' owner, the live "ums" user.
create function viewer_reaches(pid uuid, viewer uuid) returns boolean language sql stable as $$
  select pid = viewer
    or (exists (select 1 from guardianship g where g.guardian_person_id = viewer and g.pupil_person_id = pid and g.status = 'active')
        and parent_access_allowed(pid))
    or exists (select 1 from membership me join membership them on them.school_id = me.school_id
                where me.person_id = viewer and me.status = 'active' and me.role <> 'pupil'
                  and them.person_id = pid and them.status in ('active','pending','invited','suspended'))
$$;

alter table person enable row level security;
alter table person force row level security;
create policy person_viewer on person
  using (coalesce(current_setting('ums.viewer', true), '') = '' or viewer_reaches(id, nullif(current_setting('ums.viewer', true), '')::uuid));
alter table pupil_detail enable row level security;
alter table pupil_detail force row level security;
create policy pupil_detail_viewer on pupil_detail
  using (coalesce(current_setting('ums.viewer', true), '') = '' or viewer_reaches(person_id, nullif(current_setting('ums.viewer', true), '')::uuid));

-- PostgreSQL never applies row level security to a superuser. Live, UMS
-- connects as an ordinary user. The testbed, preview and tests connect as
-- postgres, so there asViewer() steps down to this role first.
do $$ begin
  if (select rolsuper from pg_roles where rolname = current_user) then
    if not exists (select 1 from pg_roles where rolname = 'ums_viewer') then create role ums_viewer nologin; end if;
    grant usage on schema public to ums_viewer;
    grant select, insert, update, delete on all tables in schema public to ums_viewer;
    grant usage, select on all sequences in schema public to ums_viewer;
    alter default privileges in schema public grant select, insert, update, delete on tables to ums_viewer;
    alter default privileges in schema public grant usage, select on sequences to ums_viewer;
  end if;
end $$;
