-- Each app's own answer for each sign-in flow (Leroy, Dec 29 2026; docs/design/13-installations.md).
-- installation_settings says which flows are allowed at all ("All apps"); these
-- say which of them an app uses. A flow works in an app only where both are on.
--
-- Pupil is app.self_signup and Teacher without a school is app.no_school_classes,
-- which were there already. self_signup used to cover Pupil + Parent too.
alter table app
  add column guest                boolean not null default false,
  add column parent_home_accounts boolean not null default false,
  add column teacher_flow         boolean not null default false,
  add column school_flow          boolean not null default false;

update app set parent_home_accounts = self_signup;

-- Off to start, except where it would stop people who can sign in today: an app
-- that a school already uses, on a server where that flow is switched on.
update app a set teacher_flow = s.teacher, school_flow = s.school
  from installation_settings s
 where a.approved and exists (select 1 from school_app sa where sa.app_code = a.code and sa.enabled);
