-- The base "School" plan is shown as "All apps" (admin page, licences), but it
-- only listed DINO features. An app asking for its own features
-- (GET /v1/me/entitlements?app=material-shop) got none, so a school on School,
-- such as BISAK (Senior), had no Materials Shop licence and no classes there
-- (Dec 5 2026). School now also carries the Materials Shop School Licence
-- features. A school's own per-app plan (scope = app) still wins over this.
insert into plan_feature (plan_code, app_code, feature_key, value)
select 'school', f.app_code, f.feature_key, f.value
  from plan_feature f
 where f.plan_code = 'materials-shop-school'
on conflict do nothing;
