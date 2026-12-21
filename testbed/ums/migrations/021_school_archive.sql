-- Archive a school (Leroy, Dec 11 2026): the site admin archives a school from
-- the Schools list. The school, its classes and its people's memberships there
-- stop working, and it is hidden from the default lists. It can be unarchived.
--
-- school.status already allows 'archived' (001). Archiving only flips statuses,
-- and marks the rows it flipped, so unarchiving puts back exactly those and
-- nothing that was disabled or suspended for another reason. Nothing is
-- deleted: accounts, people, class places and work stay as they were.
alter table school
  add column archived_at  timestamptz,
  add column archived_by  uuid references account(id),
  add column archive_note text;

-- Classes the archive disabled (status 'archived').
alter table class add column archived_with_school boolean not null default false;

-- Memberships the archive suspended (status 'suspended').
alter table membership add column suspended_with_school boolean not null default false;
