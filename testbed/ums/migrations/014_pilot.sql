-- Pilot schools (Leroy, Dec 5 2026; docs/design/10-school-agreements.md).
-- A school in a pilot lets pupils in only under test conditions, not
-- school-wide: only pupils in classes marked as pilot classes can join or sign
-- in to apps. Staff are not limited. The school still needs to be verified and
-- to have a data agreement in force.
alter table school add column rollout text not null default 'school_wide' check (rollout in ('pilot','school_wide'));
alter table class add column pilot boolean not null default false;
