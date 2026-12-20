-- GDPR day 5 (Leroy, Dec 20 2026; design rules 13, 21 and 25):
-- docs/design/14-retention-and-rights.md.
--
-- 1. account_change: the feed apps read to archive or delete their own copy
--    of a person when UMS archives or removes them (GET /v1/apps/changes).
--    Rows are written by triggers, so every path (site admin, school admin,
--    connector, archive, retention, clean-up) is covered. Ids only.
-- 2. inactive_account_flag: accounts with no sign-in for 2 years, flagged to
--    the school admin and deleted 90 days later unless they sign in.
-- 3. retention_run: one row per retention sweep (counts only).
-- 4. Agreement and acceptance records outlive the school or login they
--    belong to, for 6 years after they end (rule 25), instead of going with
--    the group or account.

-- 1. The feed -----------------------------------------------------------------

create table account_change (
  id          bigint generated always as identity primary key,
  occurred_at timestamptz not null default now(),
  person_id   uuid not null,                -- no FK: the person may be gone
  group_id    uuid,
  school_id   uuid,                         -- set when the change is at one school
  role        text,
  change      text not null check (change in ('archived','restored','removed')),
  reason      text not null,
  apps        text[] not null default '{}'  -- apps that may hold a copy (switched on at the school, or used by the login)
);
create index account_change_time on account_change (occurred_at);
create index account_change_apps on account_change using gin (apps);

-- Apps that may hold a copy of this person: switched on at a school in their
-- group, or signed in to by their login.
create function person_apps(p_group uuid, p_account uuid) returns text[] language sql stable as $$
  select coalesce(array_agg(distinct code order by code), '{}') from (
    select sa.app_code as code from school_app sa join school s on s.id = sa.school_id where s.group_id = p_group and sa.enabled
    union select x.app_code from app_access x where x.account_id = p_account
  ) t where code not in ('ums','ums-admin','ums-signup')
$$;

-- A membership stops or starts working.
create function account_change_membership() returns trigger language plpgsql as $$
declare
  p record;
  ch text;
  why text;
begin
  if new.status is not distinct from old.status then return new; end if;
  if old.status = 'active' and new.status in ('left','suspended','rejected') then
    ch := 'archived';
    why := case when new.status = 'left' then 'left_school'
                when new.suspended_with_school then 'school_archived'
                else 'suspended' end;
  elsif old.status in ('suspended','left') and new.status = 'active' then
    ch := 'restored';
    why := case when old.suspended_with_school then 'school_unarchived' else 'reinstated' end;
  else
    return new;
  end if;
  select id, group_id, account_id into p from person where id = new.person_id;
  insert into account_change (person_id, group_id, school_id, role, change, reason, apps)
  values (new.person_id, p.group_id, new.school_id, new.role, ch, why, person_apps(p.group_id, p.account_id));
  return new;
end $$;
create trigger membership_account_change after update of status on membership
  for each row execute function account_change_membership();

-- A login is switched off or on everywhere.
create function account_change_account() returns trigger language plpgsql as $$
begin
  if new.status is not distinct from old.status then return new; end if;
  if old.status = 'active' and new.status <> 'active' then
    insert into account_change (person_id, group_id, change, reason, apps)
    select p.id, p.group_id, 'archived', 'login_' || new.status, person_apps(p.group_id, new.id) from person p where p.account_id = new.id;
  elsif new.status = 'active' then
    insert into account_change (person_id, group_id, change, reason, apps)
    select p.id, p.group_id, 'restored', 'login_active', person_apps(p.group_id, new.id) from person p where p.account_id = new.id;
  end if;
  return new;
end $$;
create trigger account_account_change after update of status on account
  for each row execute function account_change_account();

-- A person is deleted from UMS. The reason comes from the transaction
-- (set_config('ums.removal_reason', ..., true)) when the caller sets one.
create function account_change_person() returns trigger language plpgsql as $$
begin
  insert into account_change (person_id, group_id, change, reason, apps)
  values (old.id, old.group_id, 'removed', coalesce(nullif(current_setting('ums.removal_reason', true), ''), 'removed'),
          person_apps(old.group_id, old.account_id));
  return old;
end $$;
create trigger person_account_change before delete on person
  for each row execute function account_change_person();

-- 2. Inactive accounts ----------------------------------------------------------

create table inactive_account_flag (
  account_id   uuid primary key references account(id) on delete cascade,
  flagged_at   timestamptz not null default now(),
  last_seen_at timestamptz,                 -- last_login_at (or created_at) when flagged
  delete_after timestamptz not null,
  notified     jsonb not null default '[]'  -- school ids whose admins were told
);

-- 3. Sweeps ----------------------------------------------------------------------

create table retention_run (
  id        bigint generated always as identity primary key,
  ran_at    timestamptz not null default now(),
  mode      text not null check (mode in ('preview','delete')),
  results   jsonb not null                  -- per job: counts only
);

-- 4. Records kept after what they belong to has gone ---------------------------

-- A school's data agreement stays 6 years after it ends, even once the school's
-- group is deleted (12 months after the end). group_ref keeps the old id.
alter table school_agreement add column group_ref uuid;
update school_agreement set group_ref = group_id;
alter table school_agreement alter column group_ref set not null;
alter table school_agreement alter column group_id drop not null;

-- A teacher's acceptance of the terms likewise outlives their login.
alter table legal_acceptance add column account_ref uuid;
update legal_acceptance set account_ref = account_id;
alter table legal_acceptance alter column account_ref set not null;
alter table legal_acceptance add column ended_at timestamptz;   -- when the login was deleted
alter table legal_acceptance alter column account_id drop not null;
alter table legal_acceptance drop constraint legal_acceptance_account_id_fkey;
alter table legal_acceptance add constraint legal_acceptance_account_id_fkey
  foreign key (account_id) references account(id) on delete set null;

create function school_agreement_group_ref() returns trigger language plpgsql as $$
begin
  new.group_ref := coalesce(new.group_ref, new.group_id);
  return new;
end $$;
create trigger school_agreement_group_ref before insert on school_agreement
  for each row execute function school_agreement_group_ref();

create function legal_acceptance_account_ref() returns trigger language plpgsql as $$
begin
  new.account_ref := coalesce(new.account_ref, new.account_id);
  return new;
end $$;
create trigger legal_acceptance_account_ref before insert on legal_acceptance
  for each row execute function legal_acceptance_account_ref();

-- When a login is deleted its acceptances stay, marked with when it went.
create function legal_acceptance_login_gone() returns trigger language plpgsql as $$
begin
  update legal_acceptance set ended_at = now() where account_id = old.id and ended_at is null;
  return old;
end $$;
create trigger account_legal_acceptance_ended before delete on account
  for each row execute function legal_acceptance_login_gone();
