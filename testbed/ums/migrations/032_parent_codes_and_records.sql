-- GDPR day 6 (Leroy, Dec 20 2026): parent link codes, locked agreement
-- records, adult-only payments. See docs/design/14-parents-and-records.md.
--
-- Rule 11: a parent links to a child only with a single-use code for that
-- pupil, which the school hands out through its own channels. UMS never
-- receives parent emails from schools for this, and the school can list and
-- remove every link.
-- Rule 25: UMS records every agreement (a school's data agreement with an
-- "I am authorised" tick, a teacher's acceptance of the terms, a parent's
-- acceptance) and nobody can edit a record after it is written. Records are
-- kept 6 years after the agreement ends, then deleted.
-- Rule 7: payments only from adult accounts; each app says whether pupil
-- sign-up is free or paid.

-- Parent access is a school setting from GDPR day 3 (migration 027 on that
-- branch). Added here too, so this works whichever merges first.
alter table school add column if not exists parent_access boolean not null default true;

-- --- parent link codes ----------------------------------------------------------

create table parent_link_code (
  id               uuid primary key default gen_random_uuid(),
  group_id         uuid not null references "group"(id) on delete cascade,
  school_id        uuid not null references school(id) on delete cascade,
  pupil_person_id  uuid not null references person(id) on delete cascade,
  code_hash        text not null unique,          -- sha256 of the code; the code itself is shown once
  created_by       uuid references person(id) on delete set null,
  created_capacity text,
  created_at       timestamptz not null default now(),
  expires_at       timestamptz not null,
  used_at          timestamptz,
  used_by_account  uuid,                           -- no FK: kept as a reference if the account goes
  guardianship_id  uuid,
  revoked_at       timestamptz
);
-- One open code per pupil: making a new one cancels the old one.
create unique index parent_link_code_one_open on parent_link_code (pupil_person_id)
  where used_at is null and revoked_at is null;
create index parent_link_code_school on parent_link_code (school_id, created_at desc);

-- How a guardianship was confirmed (school code, site admin, DINO import).
alter table guardianship add column if not exists confirmed_via text;
alter table guardianship add column if not exists linked_at timestamptz;

-- --- agreement records ------------------------------------------------------------

-- A parent's acceptance when they link to a child (rule 25).
create table parent_acceptance (
  id                 uuid primary key default gen_random_uuid(),
  account_id         uuid not null,                -- the parent's account
  guardian_person_id uuid not null,
  pupil_person_id    uuid not null,                -- the child
  group_id           uuid not null,
  school_id          uuid,
  guardianship_id    uuid,
  relationship       text not null,
  terms_version      text not null,
  privacy_version    text not null,                -- the privacy notice they saw
  responsibility     boolean not null,             -- ticked "I have parental responsibility"
  confirmed_via      text not null check (confirmed_via in ('school_code')),
  link_code_id       uuid,
  via                text,
  ip                 inet,
  accepted_at        timestamptz not null default now(),
  ended_at           timestamptz,
  ended_reason       text
);
create index parent_acceptance_account on parent_acceptance (account_id, accepted_at desc);
create index parent_acceptance_pupil on parent_acceptance (pupil_person_id);
create index parent_acceptance_guardianship on parent_acceptance (guardianship_id);

-- The "I am authorised to sign for the school" tick (null on agreements from
-- before it was recorded, and on ones Leroy records from paper).
alter table school_agreement add column signer_authorised boolean;

-- Teachers' acceptances get an end, so the 6 years can start.
alter table legal_acceptance add column ended_at timestamptz;
alter table legal_acceptance add column ended_reason text;

-- Records outlive the rows they name: an account, person or group may be
-- deleted, and the record keeps its id as plain evidence. So no foreign keys.
alter table school_agreement drop constraint if exists school_agreement_group_id_fkey;
alter table school_agreement drop constraint if exists school_agreement_signer_account_id_fkey;
alter table school_agreement drop constraint if exists school_agreement_signer_person_id_fkey;
alter table school_agreement drop constraint if exists school_agreement_ended_by_fkey;
alter table school_agreement drop constraint if exists school_agreement_recorded_by_fkey;
alter table legal_acceptance drop constraint if exists legal_acceptance_account_id_fkey;

-- The lock. A record can't be changed, except once: its end (ended_at and the
-- columns that say why) can be filled in while it has none. It can't be
-- deleted until it ended over 6 years ago. TG_ARGV lists the end columns.
create function records_locked() returns trigger language plpgsql as $$
declare
  ends text[] := tg_argv;
begin
  if tg_op = 'DELETE' then
    if old.ended_at is not null and old.ended_at < now() - interval '6 years' then return old; end if;
    raise exception '% records are kept until 6 years after they end', tg_table_name using errcode = 'P0001', hint = 'records_locked';
  end if;
  if old.ended_at is null and new.ended_at is not null
     and (to_jsonb(new) - ends) = (to_jsonb(old) - ends) then
    return new;
  end if;
  raise exception '% records cannot be edited', tg_table_name using errcode = 'P0001', hint = 'records_locked';
end $$;

create function records_no_truncate() returns trigger language plpgsql as $$
begin
  raise exception '% records cannot be truncated', tg_table_name using errcode = 'P0001', hint = 'records_locked';
end $$;

create trigger school_agreement_locked before update or delete on school_agreement
  for each row execute function records_locked('ended_at', 'ended_by', 'ended_reason');
create trigger legal_acceptance_locked before update or delete on legal_acceptance
  for each row execute function records_locked('ended_at', 'ended_reason');
create trigger parent_acceptance_locked before update or delete on parent_acceptance
  for each row execute function records_locked('ended_at', 'ended_reason');
create trigger school_agreement_no_truncate before truncate on school_agreement for each statement execute function records_no_truncate();
create trigger legal_acceptance_no_truncate before truncate on legal_acceptance for each statement execute function records_no_truncate();
create trigger parent_acceptance_no_truncate before truncate on parent_acceptance for each statement execute function records_no_truncate();

-- When what a record is about ends, the record ends, whichever code path did it.
create function end_records_on_delete() returns trigger language plpgsql as $$
begin
  if tg_table_name = 'account' then
    update legal_acceptance set ended_at = now(), ended_reason = 'account deleted' where account_id = old.id and ended_at is null;
    update parent_acceptance set ended_at = now(), ended_reason = 'account deleted' where account_id = old.id and ended_at is null;
  elsif tg_table_name = 'group' then
    update school_agreement set ended_at = now(), ended_reason = 'school data deleted' where group_id = old.id and ended_at is null;
  elsif tg_table_name = 'guardianship' then
    update parent_acceptance set ended_at = now(), ended_reason = 'link deleted' where guardianship_id = old.id and ended_at is null;
  end if;
  return old;
end $$;
create trigger account_ends_records after delete on account for each row execute function end_records_on_delete();
create trigger group_ends_records after delete on "group" for each row execute function end_records_on_delete();
create trigger guardianship_ends_records after delete on guardianship for each row execute function end_records_on_delete();

create function end_parent_acceptance_on_revoke() returns trigger language plpgsql as $$
begin
  if new.status = 'revoked' and old.status <> 'revoked' then
    update parent_acceptance set ended_at = now(), ended_reason = 'link removed' where guardianship_id = new.id and ended_at is null;
  end if;
  return new;
end $$;
create trigger guardianship_revoke_ends_acceptance after update of status on guardianship
  for each row execute function end_parent_acceptance_on_revoke();

-- --- adult-only payments, free or paid pupil sign-up per app (rule 7) ---------------

alter table app add column pupil_signup text not null default 'free' check (pupil_signup in ('free','paid'));
