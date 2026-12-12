-- Librarian (Leroy, Dec 10 2026): a new staff role at a school. Like a
-- technician it is staff with no classes: it can be invited, added and ended
-- like any other school role, and shows in the context token as
-- { "r": "librarian", "school": "<school id>" }. What a librarian may do inside
-- an app is up to each app.
alter table membership drop constraint membership_role_check;
alter table membership add constraint membership_role_check
  check (role in ('school_admin','teacher','technician','librarian','pupil'));
alter table invitation drop constraint invitation_role_check;
alter table invitation add constraint invitation_role_check
  check (role in ('school_admin','teacher','technician','librarian','pupil','guardian','group_admin'));
