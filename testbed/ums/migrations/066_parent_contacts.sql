-- The mother's and father's email address a school types for a pupil (Leroy, Dec 30 2026;
-- docs/design/24-parent-emails.md, src/parentcontacts.js). They belong to the pupil, not
-- to a class, so every class the pupil is in shows the same ones.
create table parent_contact (
  id                uuid primary key default gen_random_uuid(),
  pupil_person_id   uuid not null references person(id) on delete cascade,
  box               text not null check (box in ('mother','father')),   -- the first or the second box
  relation          text not null check (relation in ('mother','father','guardian','other')),   -- what the school calls them
  school_id         uuid not null references school(id) on delete cascade,  -- whose staff typed it
  -- Never the address itself: sealed by src/fieldcrypt.js (the key is outside the database), and
  -- a keyed fingerprint that finds the same address again without opening every one.
  email_sealed      text not null check (email_sealed like 'v1:%'),
  email_fingerprint text not null check (position('@' in email_fingerprint) = 0),
  entered_by        uuid references person(id) on delete set null,
  entered_at        timestamptz not null default now(),
  verified_at       timestamptz,                    -- the parent confirmed it; empty until then
  tries_told_at     timestamptz,                    -- when the school was told of too many wrong answers
  -- The parent link made through this address (guardianship.confirmed_via = 'parent_email').
  -- Changing or clearing the address ends it.
  guardianship_id   uuid references guardianship(id) on delete set null,
  unique (pupil_person_id, box)
);
create index parent_contact_fingerprint on parent_contact (email_fingerprint);

-- Who may see and change a pupil's parents' addresses: the school admins of the pupil's school,
-- the school group's owner or admin, and the teachers of a class the pupil is in now. Never the
-- pupil, a parent or other staff, and never at a teacher's own classes without a school.
create function viewer_runs_parent_contacts(pid uuid, viewer uuid) returns boolean language sql stable as $$
  select exists (
    select 1 from membership them join school s on s.id = them.school_id and s.status = 'active' and not s.is_personal
     where them.person_id = pid and them.role = 'pupil' and them.status = 'active' and (
       exists (select 1 from membership me where me.person_id = viewer and me.school_id = s.id and me.role = 'school_admin' and me.status = 'active')
       or exists (select 1 from group_role r join person p on p.id = r.person_id
                   where r.person_id = viewer and r.role in ('owner','admin') and p.group_id = s.group_id)
       or exists (select 1 from membership me
                    join class_member mine on mine.person_id = me.person_id and mine.role = 'teacher' and mine.status = 'active'
                    join class c on c.id = mine.class_id and c.school_id = s.id and c.status = 'active'
                    join class_member theirs on theirs.class_id = c.id and theirs.person_id = pid and theirs.role = 'pupil' and theirs.status = 'active'
                   where me.person_id = viewer and me.school_id = s.id and me.role = 'teacher' and me.status = 'active')))
$$;

-- As migrations 040 and 063: the limit underneath the checks in the code, for a request that
-- runs as one person (asViewer() in src/db.js). Without ums.viewer (jobs, exports) nothing changes.
alter table parent_contact enable row level security;
alter table parent_contact force row level security;
create policy parent_contact_viewer on parent_contact
  using (coalesce(current_setting('ums.viewer', true), '') = ''
    or viewer_runs_parent_contacts(pupil_person_id, nullif(current_setting('ums.viewer', true), '')::uuid));

-- A parent's agreement to a link made through a confirmed address.
alter table parent_acceptance drop constraint parent_acceptance_confirmed_via_check;
alter table parent_acceptance add constraint parent_acceptance_confirmed_via_check
  check (confirmed_via in ('school_code', 'home_account', 'parent_email'));

-- A school admin can keep parents away from one pupil (Leroy, Dec 30 2026). Links stay, and give nothing
-- until it is lifted. Every app asks through these functions, so no app has to know.
alter table membership add column parents_blocked_at timestamptz;
-- Or from one box only, when one parent is barred: no address can be typed there.
alter table membership add column parent_boxes_locked text[] not null default '{}' check (parent_boxes_locked <@ array['mother','father']);
create or replace function parent_access_allowed(pupil uuid) returns boolean
  language sql stable as $$
  select not exists (
    select 1 from membership m join school s on s.id = m.school_id
     where m.person_id = pupil and m.role = 'pupil' and m.status = 'active' and (not s.parent_access or m.parents_blocked_at is not null))
$$;

-- A link made through a school's address ends with the address (end_parent_contact_link below), and the
-- school's admins are emailed about it, as about a new link: the school still to be told, or empty.
alter table guardianship add column ended_tell_school_id uuid references school(id) on delete set null;

-- Staff can't read or change parent links while UMS runs as them (migration 063), and that stays so.
-- These two do the only things this page needs, for one address that person may change themselves.
-- "set ums.viewer" lasts for the function only.

-- Is there a live link made through this address? Yes or no, never whose.
create function parent_contact_linked(contact uuid) returns boolean language sql stable set ums.viewer = '' as $$
  select exists (select 1 from parent_contact pc join guardianship g on g.id = pc.guardianship_id
                  where pc.id = contact and g.status <> 'revoked' and g.confirmed_via = 'parent_email')
$$;

-- Ends that link and says which school to tell. A link the parent has since made with a code is not
-- 'parent_email' any more, so it stays. Returns the link's id, or null when there was nothing to end.
create function end_parent_contact_link(contact uuid, viewer uuid) returns uuid language sql volatile set ums.viewer = '' as $$
  update guardianship g set status = 'revoked', ended_tell_school_id = pc.school_id
    from parent_contact pc
   where pc.id = contact and g.id = pc.guardianship_id and g.status <> 'revoked' and g.confirmed_via = 'parent_email'
     and viewer_runs_parent_contacts(pc.pupil_person_id, viewer)
  returning g.id
$$;

-- The emails that ask a parent to confirm an address (src/parentverify.js). Each has its own link; only a
-- hash of it is kept. They go when the address is changed or cleared, so an old link stops working.
create table parent_contact_mail (
  id         uuid primary key default gen_random_uuid(),
  contact_id uuid not null references parent_contact(id) on delete cascade,
  class_id   uuid references class(id) on delete set null,      -- the class the teacher sent it from
  sent_by    uuid references person(id) on delete set null,
  queued_at  timestamptz not null default now(),
  tried_at   timestamptz,
  attempts   int not null default 0,
  sent_at    timestamptz,
  wrong_tries int not null default 0,        -- at the question on the page behind the link
  token_hash text unique
);
create index parent_contact_mail_contact on parent_contact_mail (contact_id);
create index parent_contact_mail_waiting on parent_contact_mail (queued_at) where sent_at is null;

-- What the person at an address asked: no updates, or "something is wrong" (then no emails at all).
-- By fingerprint, not by box, so typing the same address again for the same pupil doesn't undo it.
create table parent_email_stop (
  pupil_person_id   uuid not null references person(id) on delete cascade,
  email_fingerprint text not null check (position('@' in email_fingerprint) = 0),
  what              text not null check (what in ('unsubscribe','report')),
  reason            text check (reason in ('wrong_person','other')),
  box               text not null check (box in ('mother','father')),  -- where it was, to say so once the address is gone
  school_id         uuid not null references school(id) on delete cascade,
  at                timestamptz not null default now(),
  tell_person_id    uuid references person(id) on delete set null,  -- who sent the email, told about a report
  told_at           timestamptz,
  primary key (pupil_person_id, email_fingerprint, what),
  check ((what = 'report') = (reason is not null))
);

-- "No updates about any of my children at this school". Deleted when nothing else here has the fingerprint any more
-- (src/parentverify.js), so at the latest with the last pupil the address was typed for.
create table parent_email_stop_all (
  email_fingerprint text not null check (position('@' in email_fingerprint) = 0),
  school_id         uuid not null references school(id) on delete cascade,
  at                timestamptz not null default now(),
  primary key (email_fingerprint, school_id)
);

alter table parent_contact_mail enable row level security;
alter table parent_contact_mail force row level security;
create policy parent_contact_mail_viewer on parent_contact_mail
  using (coalesce(current_setting('ums.viewer', true), '') = ''
    or exists (select 1 from parent_contact pc where pc.id = contact_id));   -- whose own policy decides
-- Staff see what a parent asked, and can't change it.
alter table parent_email_stop enable row level security;
alter table parent_email_stop force row level security;
create policy parent_email_stop_system on parent_email_stop using (coalesce(current_setting('ums.viewer', true), '') = '');
create policy parent_email_stop_viewer on parent_email_stop for select
  using (viewer_runs_parent_contacts(pupil_person_id, nullif(current_setting('ums.viewer', true), '')::uuid));
alter table parent_email_stop_all enable row level security;
alter table parent_email_stop_all force row level security;
create policy parent_email_stop_all_system on parent_email_stop_all using (coalesce(current_setting('ums.viewer', true), '') = '');
create policy parent_email_stop_all_viewer on parent_email_stop_all for select
  using (exists (select 1 from parent_contact pc where pc.email_fingerprint = parent_email_stop_all.email_fingerprint and pc.school_id = parent_email_stop_all.school_id));
