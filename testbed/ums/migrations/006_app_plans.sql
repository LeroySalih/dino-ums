-- Plans per app (Leroy, Dec 4, 2026): each app sells its own plans, so a
-- group can hold one subscription per app on top of its base plan.
--   plan.app_code null  = a base plan for every app (Free, legacy School)
--   plan.app_code 'x'   = a plan for app x only
-- A group always has exactly one active base ('*') subscription, and at most
-- one active subscription per app.

alter table plan add column app_code text references app(code);
alter table subscription add column scope text not null default '*';
drop index subscription_one_active;
create unique index subscription_one_active on subscription (group_id, scope) where status = 'active';
-- A licence pauses only the teacher plan for the same app.
alter table licence_pause add column scope text not null default '*';

-- The Materials Shop (Keycloak client material-shop).
insert into app (code, name, keycloak_client_id) values ('material-shop', 'The Materials Shop', 'material-shop')
  on conflict (code) do nothing;

-- Starter / Pro / Advanced are retired (Leroy, Dec 4): no new sales, prices unlinked.
update plan set active = false where code in ('starter','pro','advanced');
update plan_price set active = false where plan_code in ('starter','pro','advanced');

-- The Materials Shop plans, from https://materials.mr-salih.org/pricing (Dec 4, 2026).
insert into plan (code, name, tier, is_default, app_code, rank) values
  ('materials-shop-teacher-paid', 'Teacher', 'paid', false, 'material-shop', 10),
  ('materials-shop-school', 'School Licence', 'paid', false, 'material-shop', 20)
on conflict (code) do nothing;

-- Feature keys the Materials Shop reads. Free is the base plan, so its
-- material-shop features are the Teacher Free tier.
insert into plan_feature (plan_code, app_code, feature_key, value) values
  ('free', 'material-shop', 'max_classes', '1'),
  ('free', 'material-shop', 'max_pupils_per_class', '30'),
  ('free', 'material-shop', 'live_games', 'true'),
  ('free', 'material-shop', 'pupil_history', 'false'),
  ('free', 'material-shop', 'homework', 'false'),
  ('free', 'material-shop', 'shared_results', 'false'),
  ('free', 'material-shop', 'results_by_material', 'false'),
  ('free', 'material-shop', 'school_code', 'false'),
  ('materials-shop-teacher-paid', 'material-shop', 'max_classes', '5'),
  ('materials-shop-teacher-paid', 'material-shop', 'max_pupils_per_class', '30'),
  ('materials-shop-teacher-paid', 'material-shop', 'live_games', 'true'),
  ('materials-shop-teacher-paid', 'material-shop', 'pupil_history', 'true'),
  ('materials-shop-teacher-paid', 'material-shop', 'homework', 'true'),
  ('materials-shop-teacher-paid', 'material-shop', 'shared_results', 'false'),
  ('materials-shop-teacher-paid', 'material-shop', 'results_by_material', 'false'),
  ('materials-shop-teacher-paid', 'material-shop', 'school_code', 'false'),
  ('materials-shop-school', 'material-shop', 'max_classes', '20'),
  ('materials-shop-school', 'material-shop', 'max_classes_scope', '"school"'),
  ('materials-shop-school', 'material-shop', 'max_pupils_per_class', '30'),
  ('materials-shop-school', 'material-shop', 'live_games', 'true'),
  ('materials-shop-school', 'material-shop', 'pupil_history', 'true'),
  ('materials-shop-school', 'material-shop', 'homework', 'true'),
  ('materials-shop-school', 'material-shop', 'shared_results', 'true'),
  ('materials-shop-school', 'material-shop', 'results_by_material', 'true'),
  ('materials-shop-school', 'material-shop', 'school_code', 'true')
on conflict do nothing;
