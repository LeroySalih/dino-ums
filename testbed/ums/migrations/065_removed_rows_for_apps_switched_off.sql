-- An app that a school has switched off still hears when that school's people go (design rule 13).
--
-- person_apps() named an app only while it was on at the school, or for people who signed in to it
-- themselves. So after a switch-off it was never told to delete, for example, the work a teacher had set
-- for a pupil who never signed in. Now it names every app that was ever switched on at one of the
-- group's schools, as group_apps() (056) does for a whole school. An app that was never on hears nothing.
create or replace function person_apps(p_group uuid, p_account uuid) returns text[] language sql stable as $$
  select coalesce(array_agg(distinct code order by code), '{}') from (
    select sa.app_code as code from school_app sa join school s on s.id = sa.school_id where s.group_id = p_group
    union select x.app_code from app_access x where x.account_id = p_account
    union select a.code from app a join "group" g on g.id = p_group and g.kind = 'no_school' where a.no_school_classes and a.approved
    union select a.code from "group" g join app_access x on x.account_id = g.created_by_account
                 join app a on a.code = x.app_code and a.had_no_school_classes
           where g.id = p_group and g.kind = 'no_school'
  ) t where code not in ('ums','ums-admin','ums-signup')
$$;

-- People deleted before this: the apps that weren't told get a "removed" row now, with today's date and a new
-- id, because apps read on from the last id or time they had. Only for people whose own row is still in the
-- feed (about 400 days) and whose school is still in UMS: which apps a deleted school had is no longer known.
insert into account_change (person_id, group_id, class_id, change, reason, apps)
select r.person_id, r.group_id, r.class_id, 'removed', r.reason, m.apps
  from (select distinct on (person_id) * from account_change where change = 'removed' order by person_id, id desc) r
 cross join lateral (select array_agg(distinct sa.app_code order by sa.app_code) as apps
                       from school_app sa join school s on s.id = sa.school_id
                      where s.group_id = r.group_id and sa.app_code not in ('ums','ums-admin','ums-signup')
                        and not exists (select 1 from account_change c where c.person_id = r.person_id and c.change = 'removed' and sa.app_code = any(c.apps))) m
 where m.apps is not null and not exists (select 1 from person p where p.id = r.person_id)
 order by r.id;
