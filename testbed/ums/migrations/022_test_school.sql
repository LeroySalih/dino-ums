-- Test schools (Leroy, Dec 11 2026): "BISAK (Test)" has the same classes,
-- class sizes, staff roles, apps and licensed classes as a real school, but
-- only made-up people. Apps' dev and test environments sign in to it
-- (docs/ROADMAP.md, V1). scripts/test-school.js makes and re-syncs it, and
-- writes only to schools marked is_test, so it can never change a real one.
alter table school
  add column is_test     boolean not null default false,
  add column copied_from uuid references school(id) on delete set null;
