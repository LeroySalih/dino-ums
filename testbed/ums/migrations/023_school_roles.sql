-- Roles per school (Leroy, Dec 14 2026). Each school has its own list of the
-- school roles it uses. Every school starts with all of them, so BISAK and
-- BISAK (Test) keep the roles they have today; a site admin (or the school's
-- admin) can then take roles off the list or put them back. school_admin
-- always stays on, so the school can still be run.
--
-- What a role means is unchanged: staff = role <> 'pupil', and the context
-- token caps are the same. A role that is off the list can't be given to
-- anyone at that school (new membership, invitation, class join), and taking
-- a role off the list ends everyone's membership in that role there
-- (src/schoolroles.js), so no one is left with a role the school doesn't use.
create table school_role (
  school_id uuid not null references school(id) on delete cascade,
  role      text not null check (role in ('school_admin','teacher','technician','librarian','pupil')),
  added_at  timestamptz not null default now(),
  primary key (school_id, role)
);

insert into school_role (school_id, role)
  select s.id, r.role from school s
  cross join unnest(array['school_admin','teacher','technician','librarian','pupil']) as r(role);

-- A new school starts with every role.
create function school_role_defaults() returns trigger language plpgsql as $$
begin
  insert into school_role (school_id, role)
    select new.id, r.role from unnest(array['school_admin','teacher','technician','librarian','pupil']) as r(role)
  on conflict do nothing;
  return new;
end $$;
create trigger school_role_defaults after insert on school
  for each row execute function school_role_defaults();

-- school_admin can't be taken off a school's list (deleting the school itself is fine).
create function school_role_keep_admin() returns trigger language plpgsql as $$
begin
  if old.role = 'school_admin' and exists (select 1 from school where id = old.school_id) then
    raise exception 'The school admin role is always used at a school';
  end if;
  return old;
end $$;
create trigger school_role_keep_admin before delete on school_role
  for each row execute function school_role_keep_admin();

-- The backstop for every code path: a live membership needs its role on the school's list.
create function membership_role_offered() returns trigger language plpgsql as $$
begin
  if new.status in ('pending','invited','active','suspended')
     and (tg_op = 'INSERT' or new.role is distinct from old.role or old.status not in ('pending','invited','active','suspended'))
     and not exists (select 1 from school_role sr where sr.school_id = new.school_id and sr.role = new.role) then
    raise exception 'This school doesn''t use the % role', replace(new.role, '_', ' ');
  end if;
  return new;
end $$;
create trigger membership_role_offered before insert or update on membership
  for each row execute function membership_role_offered();

-- And an invitation to a school role needs that role on the list too.
create function invitation_role_offered() returns trigger language plpgsql as $$
begin
  if new.school_id is not null
     and new.role in ('school_admin','teacher','technician','librarian','pupil')
     and not exists (select 1 from school_role sr where sr.school_id = new.school_id and sr.role = new.role) then
    raise exception 'This school doesn''t use the % role', replace(new.role, '_', ' ');
  end if;
  return new;
end $$;
create trigger invitation_role_offered before insert on invitation
  for each row execute function invitation_role_offered();
