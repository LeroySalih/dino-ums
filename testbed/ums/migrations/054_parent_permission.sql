-- A parent's permission for a child's home account (Leroy, Dec 28 2026;
-- docs/design/18-gdpr-sign-up.md). 051 is the parent link emails.
--
-- 1. Which wording of the permission box the parent ticked (PERMISSION in
--    src/homeaccounts.js). Null on older records, which are locked, and on
--    links made with a school's code, which have a box of their own.
alter table parent_acceptance add column permission_version text;

-- 2. A home account paused while two adults disagree about the permission. The
--    child can't sign in and nothing is deleted until a site admin restarts it.
alter table "group" add column home_paused_at timestamptz;

-- 3. The apps' feed can say why a login was switched off
--    (set_config('ums.archive_reason', ..., true)), as it does for removals:
--    an app keeps a paused child's work for as long as the pause lasts.
create or replace function account_change_account() returns trigger language plpgsql as $$
begin
  if new.status is not distinct from old.status then return new; end if;
  if old.status = 'active' and new.status <> 'active' then
    insert into account_change (person_id, group_id, change, reason, apps)
    select p.id, p.group_id, 'archived', coalesce(nullif(current_setting('ums.archive_reason', true), ''), 'login_' || new.status), person_apps(p.group_id, new.id)
      from person p where p.account_id = new.id;
  elsif new.status = 'active' then
    insert into account_change (person_id, group_id, change, reason, apps)
    select p.id, p.group_id, 'restored', 'login_active', person_apps(p.group_id, new.id) from person p where p.account_id = new.id;
  end if;
  return new;
end $$;
