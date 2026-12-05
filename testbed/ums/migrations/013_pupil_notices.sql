-- Teacher resets of pupil passwords and PINs are logged (audit_log) and the
-- pupil is told the next time they sign in (Leroy, Dec 5 2026). Apps get the
-- unseen notices from POST /v1/context and GET /v1/me/notices; UMS's own
-- /account page shows them too.
create table account_notice (
  id              uuid primary key default gen_random_uuid(),
  account_id      uuid not null references account(id) on delete cascade,
  person_id       uuid references person(id),
  kind            text not null check (kind in ('password_reset','pin_reset')),
  actor_person_id uuid references person(id) on delete set null,
  actor_role      text,                     -- teacher | school_admin
  created_at      timestamptz not null default now(),
  seen_at         timestamptz
);
create index account_notice_unseen on account_notice (account_id) where seen_at is null;
