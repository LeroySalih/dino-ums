# Archive a school

Leroy, 11 Dec 2026: "The schools grid should have an archive option for a
school, which will make the school and classes and pupils for that school
inactive."

## What the site admin sees

- **Schools list (`/admin`)**: an **Archive** button on each school. It opens a
  confirm page first (the same pattern as other hard-to-undo changes) that says
  how many classes and members it switches off and how many logins will be
  left with no other school. Archived schools are hidden; **Show: Archived
  schools / All schools** brings them back, each with an **Unarchive** button.
- **School page (`/admin/schools/:id`)**: an "Archive the school" section at
  the bottom of the School tab, with an optional note. An archived school shows
  a banner with the date, the note and Unarchive.
- **Claude connector**: `archive_school` (previews unless `confirm: true`),
  `unarchive_school`, and `list_schools status=archived|all`.

Every archive and unarchive is in the audit log (`admin.school.archive`,
`admin.school.unarchive`), with the counts it changed.

## What archiving does

| | Archived school |
|---|---|
| School | `status = 'archived'`, `archived_at`, `archived_by`, `archive_note`. Hidden from default lists. |
| Classes | Active ones become `archived` (disabled) and are marked `archived_with_school`. Join links and codes stop working; apps stop listing them. |
| Memberships | Active staff and pupil memberships become `suspended`, marked `suspended_with_school`. They drop out of context tokens (`caps`), school admin pages and rosters. |
| Sign-in to apps | A person with no other active school gets `403 school_archived` from `/v1/context` and no group from `/v1/me/groups`. |
| Logins | **Not** switched off. Someone in another school keeps it; a login with nothing left just has no school to sign in to. |
| Data | Nothing is deleted: people, class places, guardians, activity and app data stay. |
| Invitations, joins | Refused (they already need an active school). |
| Data agreement | **Not changed.** The 12 months read-only then deletion only start when the agreement is ended (a separate step). |
| Licences | Not changed. If a paid licence is running and the group has no other school, the confirm page says to cancel it in Paddle. |

While a school is archived, its classes can't be enabled one by one, its
memberships can't be reinstated or approved, and no classes or members can be
added. Names can still be edited, and memberships can still be ended.

## People in more than one school

- **Another group** (e.g. a teacher at two separate schools): the other school
  is untouched; they sign in there as before.
- **Another school in the same group**: their memberships there stay active,
  so the group still gives them a context token; caps list only that school,
  and only the apps switched on there count.
- **Group roles** (owner/admin of an organisation): kept.
- **Guardians** with no membership: not changed by this.

## Unarchive

Puts back exactly the classes and memberships the archive switched off (the
marked rows). Anything disabled or suspended before the archive, or ended while
it was archived, stays as it is. The school shows in the list again.

## Not done (could follow)

- Archiving does not end the data agreement or cancel Paddle; both stay
  separate, deliberate steps.
- A school admin can't archive their own school: site admin only.
