-- Fake DINO database: the identity and roster tables of planner-004, with the
-- same names, types and quirks (text user ids, mixed group_membership, the
-- legacy is_teacher flag, parent emails on profiles). Copied from
-- planner-004 src/migrations (schema.sql + 067, 102, 118, 139 and
-- 20260507_add_planner_assignments). Nothing here is read from or written to
-- the real DINO. A tiny "submissions" table stands in for DINO's content,
-- to show that data keyed on user_id still lines up after the move to UMS.

create extension if not exists pgcrypto;

create table profiles (
  user_id text primary key,
  first_name text,
  last_name text,
  is_teacher boolean default false,
  email text unique,
  password_hash text not null,
  father_email text,
  mother_email text,
  must_change_password boolean not null default false,
  active boolean not null default true,
  lesson_view_mode text,
  show_experimental_activities boolean not null default false
);

create table roles (
  role_id text primary key,
  description text,
  created_at timestamptz not null default now()
);

create table user_roles (
  user_id text not null references profiles(user_id),
  role_id text not null references roles(role_id),
  assigned_at timestamptz not null default now(),
  primary key (user_id, role_id)
);

create table groups (
  group_id text primary key,
  created_at timestamptz not null default now(),
  join_code text,
  subject text,
  active boolean default true,
  year_group integer
);

create table group_membership (
  group_id text not null references groups(group_id),
  user_id text not null references profiles(user_id),
  primary key (group_id, user_id)
);

create table timetable_slot_groups (
  teacher_id text not null references profiles(user_id),
  day text not null check (day in ('sunday','monday','tuesday','wednesday','thursday')),
  period integer not null check (period between 1 and 7),
  group_id text references groups(group_id),
  primary key (teacher_id, day, period)
);

create table pupil_sign_in_history (
  pupil_sign_in_history_id text primary key default gen_random_uuid(),
  pupil_id text not null,
  url text not null,
  signed_in_at timestamptz not null default now()
);

create table submissions (
  submission_id text primary key default gen_random_uuid(),
  activity_id text not null,
  user_id text not null,
  submitted_at timestamptz default now(),
  submission_status text not null default 'inprogress'
);
