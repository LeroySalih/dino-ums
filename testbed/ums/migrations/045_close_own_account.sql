-- A parent, or a pupil who made their own account, closes their own account
-- (Leroy, Dec 27 2026; src/closeaccount.js). The account is suspended at once;
-- the sweep deletes it once delete_after has passed. Both are cleared if a site
-- admin switches the login back on.
alter table account
  add column closed_at    timestamptz,
  add column delete_after timestamptz;
create index account_closed_due on account (delete_after) where closed_at is not null;
