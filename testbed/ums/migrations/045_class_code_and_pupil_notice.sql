-- Classes of a teacher without a school, second part (class agreement version 1,
-- Dec 27 2026; docs/design/22-teacher-without-a-school.md; src/noschool.js).

-- 1. The teacher closes the class code when the class has finished: pupils can't
--    sign in until it is opened again. Nothing else closes it.
alter table class add column code_closed_at timestamptz;

-- 2. These pupils have a privacy notice of their own (legal/pupils-no-school.md).
alter table pupil_notice_seen drop constraint pupil_notice_seen_key_stage_check;
alter table pupil_notice_seen add constraint pupil_notice_seen_key_stage_check check (key_stage in ('ks2','ks3-5','no-school'));
