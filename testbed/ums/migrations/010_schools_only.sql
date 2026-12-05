-- Schools only (Leroy, Dec 5, 2026, after the Saudi PDPL review).
-- UMS keeps no personal data outside schools. Every app either handles no
-- personal data at all, or works under a school's data agreement (the school
-- is the controller, mr-salih.org its processor). See docs/design/08-sign-up.md.
--
-- - No self-service teacher sign-up and no solo teacher spaces. Teachers come
--   only from a verified school's invitation, or Leroy adds them.
-- - No per-teacher billing: the Materials Shop Teacher plan is retired.
--
-- Existing solo_teacher / personal groups are NOT touched here. They are
-- removed by scripts/cleanup-unverified.js, which previews first and needs
-- --confirm. The group kinds stay allowed until that has run.

-- How an app treats personal data:
--   school_agreement  signs people in through UMS; only people in a verified
--                     school's group, under that school's agreement.
--   no_personal_data  never receives a person from UMS (no sign-up, no context
--                     tokens); guests, games with made-up names, files opened
--                     in the browser. UMS is not involved.
alter table app add column data_mode text not null default 'school_agreement'
  check (data_mode in ('school_agreement','no_personal_data'));

-- Per-teacher billing is gone: no new sales of the Teacher plan.
update plan set active = false where code = 'materials-shop-teacher-paid';
update plan_price set active = false where plan_code = 'materials-shop-teacher-paid';
