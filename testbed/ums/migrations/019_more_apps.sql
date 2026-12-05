-- More apps (Leroy, Dec 5 2026): Database Practice (db-sim) and Kerf join DINO
-- and the Materials Shop on the approved list, so schools can switch them on.
-- Both already sign in through Keycloak + UMS with these client ids, and their
-- context tokens use the app code as `aud`:
--   db-sim      Keycloak client db-sim      https://db-sim.mr-salih.org/
--   kerf-sabre  Keycloak client kerf-sabre  https://kerf.mr-salih.org/
-- They are NOT switched on at any school here: each school admin does that.
-- The base School plan (app_code null) already covers every app, so a school
-- on School is on the paid tier in both (they read subscription.tier).
--
-- From now on a new app needs no code change: the site admin adds it at
-- /admin/apps, and UMS finds an app by its Keycloak client id in this table
-- (UMS_APPS in .env still wins where it names a client).
insert into app (code, name, keycloak_client_id, data_mode, approved, access_policy, return_urls, purpose, data_used) values
  ('db-sim', 'Database Practice', 'db-sim', 'school_agreement', true, 'open', '{https://db-sim.mr-salih.org/}',
   'Database practice for iGCSE ICT: designing tables, validation, relationships and queries, with tasks checked as pupils work.',
   'Sign-in details (UMS person id), class lists and class names, task progress and attempts. Pupils'' databases are kept in their own browser.'),
  ('kerf-sabre', 'Kerf', 'kerf-sabre', 'school_agreement', true, 'open', '{https://kerf.mr-salih.org/}',
   'Laser cutter design and job queue for D&T: pupils design parts and send them to the school''s laser cutters.',
   'Sign-in details (UMS person id), class lists, design files, laser jobs and queue history. Logs hold ids only, never names.')
on conflict (code) do nothing;
