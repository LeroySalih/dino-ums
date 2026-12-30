# A school admin's teachers and classes

Leroy, Dec 16 and Dec 30 2026 ("schools need to invite teachers and create classes in ums"), for
release 1.1; company design rule 25. Code: `testbed/ums/src/schoolpeople.js` (the rules),
`src/schoolpeoplepages.js` (the pages), `src/invitations.js`, migration
`061_staff_invites_with_classes.sql`; tests `test/school-people.test.js`.

The pages are two sections of `/school/<id>`: **Teachers and staff** and **Classes**. Only that
school's admins (and the owner or admin of its group) can open them.

## Inviting

- Only school admins invite. The school must be verified, its agreement not ended, and the School flow on.
- The admin chooses the role and, for a teacher, the classes. The email and the invitation page
  list the classes (`invitation_class`). A teacher is put in them on accepting; a class archived
  in the meantime is left out.
- Somebody already on the staff, or archived, is invited the same way. They keep what they have
  and gain the role and classes in the invitation.
- A waiting invitation can be changed and sent again, which makes a new link, or withdrawn.

## Editing and archiving staff

- An admin changes a person's roles and a teacher's classes directly, with no new invitation.
- Archiving ends every staff role at this school, every class place and any open invitation. Apps
  hear about it through the changes feed. The person is deleted 90 days after leaving, as any leaver
  is ([17-retention-and-rights.md](17-retention-and-rights.md)); the page shows the date.
- Refused: archiving yourself, the school's only admin, or someone who runs the whole group.
- Restoring gives back the roles, never the classes. There is no handover step.

## Classes

- Only school admins make classes. `POST /v1/classes` refuses a teacher with `403 school_admins_only`.
  Teachers without a school are separate ([22-teacher-without-a-school.md](22-teacher-without-a-school.md)).
- An admin sets the name, code, subject, year group, school year, whether pupils can ask to join, and
  the teachers. The page shows the class link and code.
- An archived class keeps its people and can be restored. Apps don't show it and nobody can join it.
  `class.archived_at` records when.

## Not built

Learning assistants, subject and year leaders editing classes, groups other than classes, pages for
trusts, adding or removing pupils by hand, and deleting a class a year after it is archived.
