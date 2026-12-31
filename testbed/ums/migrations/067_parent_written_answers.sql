-- A school chooses whether linked parents see their child's written answers in Reading Ranger (Leroy, Dec 31 2026).
-- As the items of 064: it counts only while parent access is on, and null = the school hasn't changed it. It starts
-- off, in `default` in SETTINGS (src/schoolsettings.js).
alter table school
  add column parent_written_answers boolean;
