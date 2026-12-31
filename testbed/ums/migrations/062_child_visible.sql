-- Which linked children a parent sees (Version 1.1, Dec 30 2026). parent_access_allowed()
-- only asks whether a school has switched parent access off, so a child who had left the
-- school stayed in the parent's list. A parent now sees a child who is an active pupil at
-- a school in use, or who has an account made at home, while parent access allows it.
-- Used by src/caps.js, GET /v1/me/children, src/context.js and src/pupilnotice.js.
-- (061 is the school admin pages' migration.)
create function child_visible(pupil uuid) returns boolean language sql stable as $$
  select parent_access_allowed(pupil)
     and (exists (select 1 from membership m join school s on s.id = m.school_id
                   where m.person_id = pupil and m.role = 'pupil' and m.status = 'active' and s.status = 'active')
       or exists (select 1 from person p join "group" g on g.id = p.group_id where p.id = pupil and g.kind = 'home'))
$$;

-- The same for reading rows as the parent (row level security, migration 040).
create or replace function viewer_reaches(pid uuid, viewer uuid) returns boolean language sql stable as $$
  select pid = viewer
    or (exists (select 1 from guardianship g where g.guardian_person_id = viewer and g.pupil_person_id = pid and g.status = 'active')
        and child_visible(pid))
    or exists (select 1 from membership me join membership them on them.school_id = me.school_id
                where me.person_id = viewer and me.status = 'active' and me.role <> 'pupil'
                  and them.person_id = pid and them.status in ('active','pending','invited','suspended'))
$$;
