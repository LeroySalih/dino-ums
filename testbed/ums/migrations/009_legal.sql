-- Terms and Conditions and Privacy Statement (Leroy, Dec 5 2026): teachers
-- and school staff tick "I agree" when they sign up or accept a school
-- invitation. One row per account, document and version, so a new version
-- adds a row and the history stays. See docs/design/09-legal.md.
create table legal_acceptance (
  id           uuid primary key default gen_random_uuid(),
  account_id   uuid not null references account(id) on delete cascade,
  document     text not null check (document in ('terms','privacy')),
  version      text not null,
  context      text not null,             -- school_invitation | app_prompt (teacher_signup: before Dec 5 schools-only)
  via          text,                      -- app code, or 'ums'
  ip           inet,
  accepted_at  timestamptz not null default now(),
  unique (account_id, document, version)
);
create index legal_acceptance_account on legal_acceptance (account_id, accepted_at desc);

-- The versions ticked on the sign-up or invitation form, carried through the
-- Keycloak round trip and recorded once the account exists.
alter table signup_session add column legal_versions jsonb;
alter table signup_session add column client_ip inet;
