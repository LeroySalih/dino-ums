-- A teacher without a school chooses whether we may email them about our apps (company design
-- rule 4, Dec 28 2026; docs/design/22-teacher-without-a-school.md; src/noschool.js).
--
-- No row: never asked, so no product emails. Emails about the account don't look at this.
create table product_email_choice (
  account_id uuid primary key references account(id) on delete cascade,
  agreed     boolean not null,
  wording    text not null,          -- the words beside the box when they chose
  chosen_at  timestamptz not null default now()
);
