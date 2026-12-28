-- An app that a site admin unticks for classes without a school still hears when their pupils go
-- (docs/design/22-teacher-without-a-school.md).
--
-- While it was ticked, a teacher could use it to see the class and set work for a pupil who never
-- signed in. person_apps() named it only while it was ticked or for people who used it themselves,
-- so it was never told to delete that pupil's work. Now it is also told about the pupils of every
-- teacher who has used it, if it has ever been ticked. An app that was never ticked could not see
-- these pupils, so it still hears nothing about them.
alter table app add column had_no_school_classes boolean not null default false;
update app set had_no_school_classes = true where no_school_classes;

create function app_had_no_school_classes() returns trigger language plpgsql as $$
begin
  if new.no_school_classes then new.had_no_school_classes := true; end if;
  return new;
end $$;
create trigger app_had_no_school_classes before insert or update of no_school_classes on app
  for each row execute function app_had_no_school_classes();

create or replace function person_apps(p_group uuid, p_account uuid) returns text[] language sql stable as $$
  select coalesce(array_agg(distinct code order by code), '{}') from (
    select sa.app_code as code from school_app sa join school s on s.id = sa.school_id where s.group_id = p_group and sa.enabled
    union select x.app_code from app_access x where x.account_id = p_account
    union select a.code from app a join "group" g on g.id = p_group and g.kind = 'no_school' where a.no_school_classes and a.approved
    union select a.code from "group" g join app_access x on x.account_id = g.created_by_account
                 join app a on a.code = x.app_code and a.had_no_school_classes
           where g.id = p_group and g.kind = 'no_school'
  ) t where code not in ('ums','ums-admin','ums-signup')
$$;
