-- School settings with private defaults, and each school's breach contact
-- (GDPR design rules 5, 8, 11 and 16; Leroy, Dec 20 2026; GDPR day 3).
-- docs/design/14-school-settings.md.
--
-- Pupils in a school have no privacy settings of their own: the school sets
-- them for all its pupils, starting at the most private value. Leaderboards,
-- rankings and showing work to other pupils start OFF. Apps read the settings
-- from GET /v1/me/school-settings and must not offer what is off.
alter table school
  add column if not exists pupil_leaderboards boolean not null default false,
  add column if not exists pupil_rankings     boolean not null default false,
  add column if not exists pupil_sharing      boolean not null default false,
  -- Rule 11: parents see their child's work unless the school switches it
  -- off; class and school averages for parents start off (groups of 10 or
  -- more, average only); anonymised use is on with an opt-out; identifiable
  -- use (e.g. per-school learning-gains results) needs the school to opt in.
  add column if not exists parent_access      boolean not null default true,
  add column if not exists parent_averages    boolean not null default false,
  add column if not exists anonymised_use     boolean not null default true,
  add column if not exists identifiable_use   boolean not null default false,
  -- Rule 16: who mr-salih.org tells first if the school's data is in a breach,
  -- and how. No person chosen = every active school admin. An extra address
  -- (e.g. the school's data protection officer) is optional and must be on the
  -- school's own email domain when it has one; a phone is needed only when
  -- the method includes a call.
  add column if not exists breach_contact_person_id uuid references person(id) on delete set null,
  add column if not exists breach_contact_email     citext,
  add column if not exists breach_alert_method      text not null default 'email'
    check (breach_alert_method in ('email', 'email_and_phone')),
  add column if not exists breach_contact_phone     text,
  add constraint breach_phone_when_called
    check (breach_alert_method = 'email' or breach_contact_phone is not null);

-- A parent sees a child only while every school the child is a pupil at
-- allows parent access (src/caps.js, /v1/me/children).
create or replace function parent_access_allowed(pupil uuid) returns boolean
  language sql stable as $$
  select not exists (
    select 1 from membership m join school s on s.id = m.school_id
     where m.person_id = pupil and m.role = 'pupil' and m.status = 'active' and not s.parent_access)
$$;
