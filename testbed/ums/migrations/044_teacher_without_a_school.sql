-- Classes run by a teacher without a school (Leroy, Dec 27 2026; company
-- design rule 25; docs/design/22-teacher-without-a-school.md; src/noschool.js).
--
-- The teacher makes a class of made-up names. Each pupil account has a made-up
-- name and a PIN, and signs in with those and the class code. UMS never holds a
-- pupil's name. A class nobody has used for 90 days goes, with its pupils.

-- 1. The group: one per teacher. Its one school row is personal (is_personal)
--    and only carries memberships; no page or token shows it.
alter table "group" drop constraint group_kind_check;
alter table "group" add constraint group_kind_check
  check (kind in ('organisation','school','solo_teacher','personal','home','no_school'));

-- 2. The switch on the Installation page (off until a site admin switches it
--    on, as for every way in), and the tick for each app.
alter table installation_settings add column teacher_no_school boolean not null default false;
alter table app add column no_school_classes boolean not null default false;

-- 3. The class. last_used_at is set on these classes only: it is what marks
--    them, and what the 90 days count from.
alter table class add column last_used_at timestamptz;
create index class_last_used on class (last_used_at) where last_used_at is not null;
-- Pupils type the class code, so it is unique across every such class.
create unique index class_code_no_school on class (code) where last_used_at is not null;

-- 4. The short data agreement: who accepted which version, when and from
--    where. Locked like the other agreement records (migration 032), and kept
--    for 6 years after the account goes.
create table class_agreement (
  id           uuid primary key default gen_random_uuid(),
  account_id   uuid not null,               -- no FK: the record outlives the account
  signer_name  text not null,
  version      text not null,
  via          text,
  ip           inet,
  accepted_at  timestamptz not null default now(),
  ended_at     timestamptz,
  ended_reason text,
  unique (account_id, version)
);
create trigger class_agreement_locked before update or delete on class_agreement
  for each row execute function records_locked('ended_at', 'ended_reason');
create trigger class_agreement_no_truncate before truncate on class_agreement
  for each statement execute function records_no_truncate();
create function end_class_agreement() returns trigger language plpgsql as $$
begin
  update class_agreement set ended_at = now(), ended_reason = 'account deleted' where account_id = old.id and ended_at is null;
  return old;
end $$;
create trigger account_ends_class_agreement after delete on account
  for each row execute function end_class_agreement();

-- 5. New PINs, to show and print for an hour. Sealed with a key that is only in
--    the page's address, so the database never holds a readable PIN.
create table class_pin_sheet (
  id_hash    text primary key,
  class_id   uuid not null references class(id) on delete cascade,
  account_id uuid not null references account(id) on delete cascade,
  sealed     bytea not null,
  expires_at timestamptz not null
);

-- 6. The apps' feed says which class went, so an app can also delete what it
--    holds for the class. Null on every other change. A teacher of such classes
--    goes with their own reason, class_teacher_removed, whatever removed them, so an
--    app can also delete what it keeps for the teacher alone.
alter table account_change add column class_id uuid;

-- Apps that take these classes may hold a copy of their pupils.
create or replace function person_apps(p_group uuid, p_account uuid) returns text[] language sql stable as $$
  select coalesce(array_agg(distinct code order by code), '{}') from (
    select sa.app_code as code from school_app sa join school s on s.id = sa.school_id where s.group_id = p_group and sa.enabled
    union select x.app_code from app_access x where x.account_id = p_account
    union select a.code from app a join "group" g on g.id = p_group and g.kind = 'no_school' where a.no_school_classes and a.approved
  ) t where code not in ('ums','ums-admin','ums-signup')
$$;

create or replace function account_change_person() returns trigger language plpgsql as $$
declare
  why text := coalesce(nullif(current_setting('ums.removal_reason', true), ''), 'removed');
begin
  if exists (select 1 from "group" where id = old.group_id and kind = 'no_school' and created_by_account = old.account_id) then
    why := 'class_teacher_removed';
  end if;
  insert into account_change (person_id, group_id, change, reason, apps, class_id)
  values (old.id, old.group_id, 'removed', why,
          person_apps(old.group_id, old.account_id), nullif(current_setting('ums.removal_class', true), '')::uuid);
  return old;
end $$;

-- 7. Sign-up kind: a teacher's own account, from the class page.
alter table signup_session drop constraint signup_session_kind_check;
alter table signup_session add constraint signup_session_kind_check
  check (kind in ('teacher','pupil','existing','web','self','parent','school','web_mfa','class_teacher'));
