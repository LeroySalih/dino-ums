-- The last three limits of design rule 15 (Leroy, Dec 28 2026; src/alerts.js,
-- src/keycloakevents.js, src/changes.js; docs/design/20-exports-and-alerts.md).
-- pupil_change and failed_sign_in only count the last minutes: the server
-- deletes rows after a day. Ids only.

-- 1. Pupils deleted, archived or moved. Triggers note each one, so every page,
--    the connector and the API are covered; src/people.js audit() then fills in
--    who did it, in the same transaction.
create table pupil_change (
  id               bigint generated always as identity primary key,
  occurred_at      timestamptz not null default now(),
  txid             xid8 not null default pg_current_xact_id(),
  person_id        uuid not null,           -- no FK: the pupil may be gone
  change           text not null check (change in ('deleted','archived','moved')),
  actor_account_id uuid                     -- null: nobody (a job), or not filled in yet
);
create index pupil_change_new on pupil_change (txid) where actor_account_id is null;
create index pupil_change_actor on pupil_change (actor_account_id, occurred_at);
create index pupil_change_time on pupil_change (occurred_at);

-- Their place at a school ends or is suspended, or is deleted with them.
create function pupil_change_membership() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    insert into pupil_change (person_id, change) values (old.person_id, 'deleted');
  elsif old.status = 'active' and new.status in ('left','suspended','rejected') then
    insert into pupil_change (person_id, change) values (old.person_id, 'archived');
  end if;
  return null;
end $$;
create trigger membership_pupil_gone after delete on membership
  for each row when (old.role = 'pupil') execute function pupil_change_membership();
create trigger membership_pupil_archived after update of status on membership
  for each row when (old.role = 'pupil') execute function pupil_change_membership();

-- They are taken out of a class, which is also how a pupil is moved to another.
create function pupil_change_class() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    insert into pupil_change (person_id, change) values (old.person_id, 'deleted');
  elsif old.status = 'active' and new.status = 'left' then
    insert into pupil_change (person_id, change) values (old.person_id, 'moved');
  end if;
  return null;
end $$;
create trigger class_member_pupil_gone after delete on class_member
  for each row when (old.role = 'pupil') execute function pupil_change_class();
create trigger class_member_pupil_moved after update of status on class_member
  for each row when (old.role = 'pupil') execute function pupil_change_class();

-- Their login is switched off.
create function pupil_change_account() returns trigger language plpgsql as $$
begin
  insert into pupil_change (person_id, change)
  select p.id, 'archived' from person p where p.account_id = new.id
     and (exists (select 1 from membership m where m.person_id = p.id and m.role = 'pupil')
          or exists (select 1 from class_member c where c.person_id = p.id and c.role = 'pupil'));
  return null;
end $$;
create trigger account_pupil_archived after update of status on account
  for each row when (old.status = 'active' and new.status <> 'active') execute function pupil_change_account();

-- 2. Failed sign-ins, to spot one address trying many usernames. `who` is the
--    Keycloak user id, or for an unknown username a keyed hash whose key is
--    never stored: never what was typed.
create table failed_sign_in (
  id          bigint generated always as identity primary key,
  occurred_at timestamptz not null,
  ip          inet not null,
  who         text not null,
  flagged     boolean not null default false
);
create index failed_sign_in_ip on failed_sign_in (ip, occurred_at);
create index failed_sign_in_time on failed_sign_in (occurred_at);

-- 3. When each app last read the list of archived and removed people.
alter table app
  add column changes_read_at timestamptz,
  add column sync_alerted_at timestamptz;   -- set when it is overdue, cleared when it reads again
update app a set changes_read_at = l.at
  from (select via_app, max(occurred_at) as at from audit_log where action = 'app.read.changes' and outcome = 'ok' group by via_app) l
 where l.via_app = a.code;
