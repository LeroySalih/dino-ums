-- A parent, or a pupil who made their own account, closes their own account
-- (Leroy, Dec 27 2026; src/closeaccount.js). The account is suspended at once;
-- the sweep deletes it once delete_after has passed. Both are cleared if a site
-- admin switches the login back on. "if not exists": the preview has run this as 045.
alter table account
  add column if not exists closed_at    timestamptz,
  add column if not exists delete_after timestamptz;
create index if not exists account_closed_due on account (delete_after) where closed_at is not null;
