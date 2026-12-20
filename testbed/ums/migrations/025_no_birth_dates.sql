-- Minimum data (GDPR design rule 2, Leroy, Dec 20 2026): UMS holds no birth
-- year or month, nor any date of birth. Apps ask for a year group instead.
-- account.birth_year_month (001) and signup_session.birth_year_month (007)
-- were only for a self sign-up age gate that was never switched on, and no
-- code writes them.
--
-- This drops the columns only while they are empty. If any row holds a value
-- the migration stops (and the deploy rolls back), so no birth date is ever
-- deleted without Leroy deciding it first.
do $$
declare n_account bigint; n_session bigint;
begin
  select count(*) into n_account from account where birth_year_month is not null;
  select count(*) into n_session from signup_session where birth_year_month is not null;
  if n_account > 0 or n_session > 0 then
    raise exception 'birth_year_month holds % account and % sign-up values: ask Leroy before deleting them (see migration 025)', n_account, n_session;
  end if;
end $$;

alter table account drop column birth_year_month;
alter table signup_session drop column birth_year_month;
