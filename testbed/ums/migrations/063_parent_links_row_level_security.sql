-- Row level security for parent links and single-use parent codes (Version 1.1,
-- Dec 30 2026; docs/design/12-access-rules.md). As migration 040: these are limits
-- underneath the checks in the code, and only for a request that runs as one
-- person (asViewer() in src/db.js sets ums.viewer). Without ums.viewer (jobs, a parent
-- using a code, site admin, the school's list of parents) nothing changes.

-- A link: only the parent and the pupil in it may read it, and nobody may make,
-- change or delete one while running as a person. Staff are left out on purpose: a new
-- page that needs links as staff has to add its own policy.
alter table guardianship enable row level security;
alter table guardianship force row level security;
create policy guardianship_system on guardianship
  using (coalesce(current_setting('ums.viewer', true), '') = '');
create policy guardianship_own on guardianship for select
  using (nullif(current_setting('ums.viewer', true), '')::uuid in (guardian_person_id, pupil_person_id));

-- A code: only active staff of the school it is for, or the school group's owner
-- or admin. Never a parent or a pupil.
create function viewer_runs_codes(sid uuid, gid uuid, viewer uuid) returns boolean language sql stable as $$
  select exists (select 1 from membership m where m.person_id = viewer and m.school_id = sid and m.status = 'active' and m.role not in ('pupil','guardian'))
    or exists (select 1 from group_role r join person p on p.id = r.person_id
                where r.person_id = viewer and r.role in ('owner','admin') and p.group_id = gid)
$$;
alter table parent_link_code enable row level security;
alter table parent_link_code force row level security;
create policy parent_link_code_viewer on parent_link_code
  using (coalesce(current_setting('ums.viewer', true), '') = ''
    or viewer_runs_codes(school_id, group_id, nullif(current_setting('ums.viewer', true), '')::uuid));

-- child_visible() (062) found a home child through their own person row, whose policy asks
-- viewer_reaches(), which asks child_visible() again without end ("stack depth limit
-- exceeded") for a home child, or a child who had left their school. The link itself says
-- it was made with a home account (src/homeaccounts.js), and its policy asks no function.
create or replace function child_visible(pupil uuid) returns boolean language sql stable as $$
  select parent_access_allowed(pupil)
     and (exists (select 1 from membership m join school s on s.id = m.school_id
                   where m.person_id = pupil and m.role = 'pupil' and m.status = 'active' and s.status = 'active')
       or exists (select 1 from guardianship g where g.pupil_person_id = pupil and g.confirmed_via = 'home_account' and g.status = 'active'))
$$;
