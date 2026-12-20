-- No pupil data without the school's permission (GDPR design rule 3, Leroy,
-- Dec 20 2026): a new school starts with its pupil data access rules ON, so
-- deny by default applies from the first pupil. Until now every school
-- started off (today's roster behaviour, migration 024).
--
-- Existing schools are NOT changed here: switching one on changes what its
-- apps receive, so each is switched on (off -> shadow -> on) from its Pupil
-- data page, or set_access_mode, before real pupil data goes in.
alter table school alter column access_rules set default 'on';
