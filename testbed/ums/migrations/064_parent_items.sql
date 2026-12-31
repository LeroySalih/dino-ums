-- A school chooses, item by item, what linked parents see in the apps (Leroy, Dec 30 2026).
-- All of it counts only while parent access is on. Averages for parents have their own column
-- since 027 (parent_averages). null = the school hasn't changed it; where an item starts is in
-- one place, `default` in SETTINGS (src/schoolsettings.js).
alter table school
  add column parent_scores      boolean,
  add column parent_practice    boolean,
  add column parent_topics      boolean,
  add column parent_working_out boolean;
