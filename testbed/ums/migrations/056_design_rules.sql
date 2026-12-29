-- Changes from the review against the company design rules (Leroy, Dec 29 2026).

-- Rule 2: a pupil is never asked for an email address when they join a class.
-- The school's switch stays, only for school admins adding one themselves.
alter table school rename column join_ask_email to pupil_emails;

-- Rule 11: anonymous totals are off until the school opts in. The old switch was
-- on by default, so no school has chosen it yet: every school starts at off.
alter table school alter column anonymised_use set default false;
update school set anonymised_use = false where anonymised_use;
-- A pupil who objects (or whose parent does) is left out of future totals.
alter table person add column no_anonymous_totals boolean not null default false;

-- Rule 15: the audit log can't be changed or cut short, not even by UMS itself.
-- Only alerted_at (the alert was sent) may be filled in, once. A row can be
-- deleted when it is 6 years old.
create function audit_log_locked() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    if old.occurred_at < now() - interval '6 years' then return old; end if;
    raise exception 'the audit log is kept for 6 years' using errcode = 'P0001', hint = 'records_locked';
  end if;
  if tg_op = 'UPDATE' and old.alerted_at is null and (to_jsonb(new) - 'alerted_at') = (to_jsonb(old) - 'alerted_at') then
    return new;
  end if;
  raise exception 'the audit log cannot be changed' using errcode = 'P0001', hint = 'records_locked';
end $$;
create trigger audit_log_locked before update or delete on audit_log for each row execute function audit_log_locked();
create trigger audit_log_no_truncate before truncate on audit_log for each statement execute function audit_log_locked();
