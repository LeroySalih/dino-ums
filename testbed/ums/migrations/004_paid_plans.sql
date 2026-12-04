-- Paid plans sold through Paddle (Leroy, Dec 4, 2026). For testing, each one
-- unlocks the same as School; change the features when the tiers are decided.
-- Paddle prices are linked to these by scripts/paddle-catalog.js --map.
insert into plan (code, name, tier, is_default) values
  ('starter', 'Starter', 'paid', false),
  ('pro', 'Pro', 'paid', false),
  ('advanced', 'Advanced', 'paid', false)
on conflict (code) do nothing;

insert into plan_feature (plan_code, app_code, feature_key, value)
select p.code, f.app_code, f.feature_key, f.value
  from (values ('starter'), ('pro'), ('advanced')) p(code)
  cross join plan_feature f where f.plan_code = 'school'
on conflict do nothing;
