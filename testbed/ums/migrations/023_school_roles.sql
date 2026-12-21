-- Roles per school (Leroy, Dec 14-15 2026). Each school has its own list of
-- roles. Every school starts with the five standard roles, so BISAK and BISAK
-- (Test) keep the roles they have today. At school level a role can then be:
--   - added: a new role of the school's own (key custom_<name>), staff with
--     no classes, like a technician;
--   - renamed: the school's own name for it (the key, and so the token's
--     `r`, never changes);
--   - archived, and restored. Archiving takes the role away from everyone at
--     the school who has it (src/schoolroles.js); restoring gives it back to
--     no one. school_admin can't be archived, so the school can still be run.
--
-- What the standard roles mean is unchanged: staff = role <> 'pupil', and the
-- context token caps are the same.
create table school_role (
  school_id   uuid not null references school(id) on delete cascade,
  role        text not null check (role in ('school_admin','teacher','technician','librarian','pupil')
                                   or role ~ '^custom_[a-z0-9_]{1,40}$'),
  label       text check (label is null or length(btrim(label)) between 1 and 60),  -- null = the standard name
  archived_at timestamptz,
  added_at    timestamptz not null default now(),
  primary key (school_id, role),
  check (role not like 'custom\_%' or label is not null)
);

insert into school_role (school_id, role)
  select s.id, r.role from school s
  cross join unnest(array['school_admin','teacher','technician','librarian','pupil']) as r(role);

-- A new school starts with the standard roles.
create function school_role_defaults() returns trigger language plpgsql as $$
begin
  insert into school_role (school_id, role)
    select new.id, r.role from unnest(array['school_admin','teacher','technician','librarian','pupil']) as r(role)
  on conflict do nothing;
  return new;
end $$;
create trigger school_role_defaults after insert on school
  for each row execute function school_role_defaults();

-- Roles are archived, not deleted (deleting the school itself is fine), and
-- school_admin is never archived.
create function school_role_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from school where id = old.school_id) then
      raise exception 'Roles are archived, not deleted';
    end if;
    return old;
  end if;
  if new.role = 'school_admin' and new.archived_at is not null then
    raise exception 'The school admin role is always used at a school';
  end if;
  return new;
end $$;
create trigger school_role_guard before update or delete on school_role
  for each row execute function school_role_guard();

-- The name a school shows for a role: its own, else the standard one.
create function school_role_label(sid uuid, r text) returns text language sql stable as $$
  select coalesce((select label from school_role where school_id = sid and role = r),
    case r when 'school_admin' then 'School admin' when 'teacher' then 'Teacher' when 'technician' then 'Technician'
           when 'librarian' then 'Librarian' when 'pupil' then 'Pupil' else r end)
$$;

-- Memberships and invitations may now hold a school's own roles.
alter table membership drop constraint membership_role_check;
alter table membership add constraint membership_role_check
  check (role in ('school_admin','teacher','technician','librarian','pupil') or role ~ '^custom_[a-z0-9_]{1,40}$');
alter table invitation drop constraint invitation_role_check;
alter table invitation add constraint invitation_role_check
  check (role in ('school_admin','teacher','technician','librarian','pupil','guardian','group_admin') or role ~ '^custom_[a-z0-9_]{1,40}$');

-- The backstop for every code path: a live membership needs a role the school uses.
create function membership_role_offered() returns trigger language plpgsql as $$
begin
  if new.status in ('pending','invited','active','suspended')
     and (tg_op = 'INSERT' or new.role is distinct from old.role or old.status not in ('pending','invited','active','suspended'))
     and not exists (select 1 from school_role sr where sr.school_id = new.school_id and sr.role = new.role and sr.archived_at is null) then
    raise exception 'This school doesn''t use the % role', school_role_label(new.school_id, new.role);
  end if;
  return new;
end $$;
create trigger membership_role_offered before insert or update on membership
  for each row execute function membership_role_offered();

-- And an invitation to a school role needs one the school uses too.
create function invitation_role_offered() returns trigger language plpgsql as $$
begin
  if new.school_id is not null and new.role not in ('guardian','group_admin')
     and not exists (select 1 from school_role sr where sr.school_id = new.school_id and sr.role = new.role and sr.archived_at is null) then
    raise exception 'This school doesn''t use the % role', school_role_label(new.school_id, new.role);
  end if;
  return new;
end $$;
create trigger invitation_role_offered before insert on invitation
  for each row execute function invitation_role_offered();
