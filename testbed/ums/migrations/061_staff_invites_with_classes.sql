-- School admins look after their teachers and classes (Leroy, Dec 16 and 30
-- 2026; src/schoolpeople.js).

-- The classes a teacher's invitation puts them in, chosen by the school admin
-- when inviting. The places are made when the invitation is accepted, and only
-- in classes that are still active then.
create table invitation_class (
  invitation_id uuid not null references invitation(id) on delete cascade,
  class_id      uuid not null references class(id) on delete cascade,
  primary key (invitation_id, class_id)
);
create index invitation_class_class on invitation_class (class_id);

-- When a class was archived, whoever archived it (school admin, site admin,
-- connector, or with its whole school). Nothing is deleted by this date yet.
alter table class add column archived_at timestamptz;
update class set archived_at = now() where status = 'archived';
create function class_archived_at() returns trigger language plpgsql as $$
begin
  if new.status is distinct from old.status then
    new.archived_at := case when new.status = 'archived' then now() end;
  end if;
  return new;
end $$;
create trigger class_archived_at before update of status on class
  for each row execute function class_archived_at();
