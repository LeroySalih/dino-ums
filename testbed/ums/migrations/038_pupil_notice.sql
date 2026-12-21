-- The pupil privacy notice (GDPR design rules 1 and 20, Dec 20 2026; src/pupilnotice.js).
-- One row each time a pupil is shown a notice they had not seen: which version
-- (KS2 or KS3 to KS5), and whether a parent or carer could see their progress
-- then. A new version, or a parent link starting or ending, shows it again.
-- Rows are never changed; they go when the account goes.
-- "if not exists": the preview applied this file as 027_pupil_notice.sql before it was renumbered.
create table if not exists pupil_notice_seen (
  id             uuid primary key default gen_random_uuid(),
  account_id     uuid not null references account(id) on delete cascade,
  key_stage      text not null check (key_stage in ('ks2','ks3-5')),
  version        text not null,
  parent_can_see boolean not null,
  via            text,
  seen_at        timestamptz not null default now(),
  unique (account_id, key_stage, version, parent_can_see)
);
