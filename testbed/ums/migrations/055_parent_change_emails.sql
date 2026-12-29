-- Emails to parents about a change to the terms, the privacy statement or the
-- apps (design rule 25, Leroy, Dec 28 2026; src/parentemails.js). An important
-- change is emailed at least 30 days before it starts.
create table parent_change_email (
  id         uuid primary key,              -- made with the form, so pressing Send twice sends once
  important  boolean not null,
  subject    text not null,
  body       text not null,                 -- what the site admin typed; no personal data
  starts_on  date,
  created_by uuid,                          -- the site admin's account; no FK, kept if the account goes
  created_at timestamptz not null default now(),
  check (not important or starts_on >= (created_at at time zone 'UTC')::date + 30)
);
-- One row per parent. The address is read when the email goes, never copied here.
create table parent_change_email_to (
  email_id   uuid not null references parent_change_email(id) on delete cascade,
  account_id uuid not null references account(id) on delete cascade,
  attempts   int not null default 0,
  tried_at   timestamptz,
  sent_at    timestamptz,
  primary key (email_id, account_id)
);
create index parent_change_email_waiting on parent_change_email_to (tried_at) where sent_at is null;
