-- Asked for by Maths Ranger (Leroy, Dec 29 2026; design rules 13 and 14).
--
-- 1. The apps' feed gets one row when a whole school is deleted, so an app can also delete what
--    belongs to no pupil: tests a teacher made, work set for a class, the school's settings.
--    group_id says which. person_id is not a person here: it is all zeros, because apps already
--    refuse a page with an empty person_id. An app that doesn't know the change ignores it.
alter table account_change drop constraint account_change_change_check;
alter table account_change add constraint account_change_change_check
  check (change in ('archived','restored','removed','class_removed','group_removed'));

-- Every app that may hold something of a group: ever switched on at one of its schools (also if it
-- is off now), used by one of its people, or told about one of them before.
create function group_apps(p_group uuid) returns text[] language sql stable as $$
  select coalesce(array_agg(distinct code order by code), '{}') from (
    select sa.app_code as code from school_app sa join school s on s.id = sa.school_id where s.group_id = p_group
    union select x.app_code from app_access x join person p on p.account_id = x.account_id where p.group_id = p_group
    union select unnest(c.apps) from account_change c where c.group_id = p_group
  ) t where code not in ('ums','ums-admin','ums-signup')
$$;
create index if not exists account_change_group on account_change (group_id);

-- 2. Where UMS asks an app for a school's work when an export link is opened (src/appexports.js).
--    Each installation has its own addresses, so a site admin sets it (Site admin > Apps). Null: not asked.
alter table app add column export_url text;
