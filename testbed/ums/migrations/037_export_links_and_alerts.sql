-- GDPR day 4 (Leroy, Dec 20 2026; company design rules 14 and 15,
-- docs/design/20-exports-and-alerts.md).
--
-- 1. A school admin's export is an emailed single-use link too, like a
--    teacher's (kind 'school'; class_ids is empty for it).
-- 2. Opening any export link needs a fresh sign-in with a second factor:
--    web_session.mfa_at is when this session last did one.
-- 3. Warning signs in the audit log: flag ('warn' or 'high') and why, and
--    when a high one was sent as an alert.
alter table data_export drop constraint data_export_kind_check;
alter table data_export add constraint data_export_kind_check check (kind in ('teacher_classes', 'school'));

alter table web_session add column mfa_at timestamptz;

alter table audit_log
  add column flag        text check (flag in ('warn', 'high')),
  add column flag_reason text,
  add column alerted_at  timestamptz,
  add check ((flag is null) = (flag_reason is null));
create index audit_log_flagged on audit_log (id desc) where flag is not null;
create index audit_log_unalerted on audit_log (id) where flag = 'high' and alerted_at is null;
create index audit_log_actor_time on audit_log (actor_account_id, occurred_at desc);
create index audit_log_group_time on audit_log (group_id, occurred_at desc);

-- 4. Sign-in for an export link goes through Keycloak's ums-export client
--    (password + authenticator app code): signup_session kind 'web_mfa'.
alter table signup_session drop constraint signup_session_kind_check;
alter table signup_session add constraint signup_session_kind_check check (kind in ('teacher','pupil','existing','web','self','parent','school','web_mfa'));
