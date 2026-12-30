-- Whether a school's linked parents may see a pupil's working out (Leroy, Dec 30 2026):
-- a pupil can write anything on the drawing pad. Counts only while parent access is on.
-- null = the school hasn't chosen; what that means is in one place, SETTINGS in src/schoolsettings.js.
alter table school add column parent_working_out boolean;
