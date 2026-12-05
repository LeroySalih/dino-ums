-- Exports (Leroy, Dec 5 2026; docs/design/10-school-agreements.md).
-- A teacher's export of their own classes is a single-use link, at most a
-- day old, emailed to their school address, that needs sign-in as the same
-- account. Only the hash of the link's token is kept.
create table data_export (
  id          uuid primary key default gen_random_uuid(),
  kind        text not null check (kind in ('teacher_classes')),
  group_id    uuid not null references "group"(id),
  school_id   uuid not null references school(id),
  person_id   uuid not null references person(id),
  account_id  uuid not null references account(id),
  class_ids   uuid[] not null,
  token_hash  text unique not null,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  used_at     timestamptz,
  check (expires_at <= created_at + interval '1 day')
);
create index data_export_account on data_export (account_id, created_at desc);
