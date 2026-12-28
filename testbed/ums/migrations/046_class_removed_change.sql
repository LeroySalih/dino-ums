-- The apps' feed gets a row for a deleted class itself (docs/design/22-teacher-without-a-school.md).
--
-- Until now a deleted class was only named on its pupils' rows, so an app never heard of a class
-- whose pupils had all been removed before. person_id is the class's teacher, who is NOT removed:
-- it has a change of its own, so an app that only knows archived, restored and removed ignores it.
alter table account_change drop constraint account_change_change_check;
alter table account_change add constraint account_change_change_check
  check (change in ('archived','restored','removed','class_removed'));
