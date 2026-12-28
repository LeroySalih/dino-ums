-- When the school's admins were emailed about a parent link made with a code
-- (src/parents.js, tellSchoolsOfLinks). Links made before this count as told.
alter table guardianship add column school_told_at timestamptz;
update guardianship set school_told_at = now();
