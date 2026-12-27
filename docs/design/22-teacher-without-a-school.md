# Classes run by a teacher without a school

Leroy, Dec 27 2026, asked for by Maths Ranger; company design rule 25. This changes the
Dec 5 rule "no public teacher sign-up" ([08-sign-up.md](08-sign-up.md)) for this one kind
of class. Code: `testbed/ums/src/noschool.js` (the rules), `src/noschoolpages.js` (the
pages), `src/madeupnames.js`, `src/classpdf.js`, `legal/class-agreement.md`, migration
`044_teacher_without_a_school.sql`, the Keycloak form `pupil-class.ftl`; tests
`test/no-school.test.js`.

A teacher makes a class with a chosen number of pupils. UMS gives each one a made-up name
("Red Goose") and a PIN, and a PDF with a blank space to write each pupil's real name by
hand. The pupil signs in with the class code, the made-up name and the PIN. **UMS and the
apps never hold a pupil's real name.** These teachers are not checked by anyone, so they
are not trusted with more than that.

## Switches

- **Teacher without a school** at Site admin > Installation, off everywhere to start
  ([13-installations.md](13-installations.md)). Off stops new teachers, classes and pupils;
  classes that exist still work, and their PINs can still be changed.
- **Takes classes without a school** on each app (Site admin > Apps, `app.no_school_classes`), also
  off to start. Any other app doesn't see these groups and answers `403 app_not_for_no_school`.

## The teacher

1. The app's Sign in, "Create an account", "My class (I am a teacher)": `/signup/class`,
   then Keycloak's registration page with a checked email address.
2. `/account/classes`: the short data agreement. Accepting it is recorded in
   `class_agreement` (name, version, time, IP; it can't be changed, and is kept 6 years after the
   account goes). A new version has to be accepted before the next class is made.
3. A class: name, optional year group, 1 to 40 pupils, at most 10 classes at a time.
4. The PINs, on the page and as a PDF, for one hour. They are kept sealed with a key that
   is only in the page's address (`class_pin_sheet`), so the database never holds a
   readable PIN. After that a teacher can only make new ones.

Anyone with a pupil's account, an unchecked email address or a staff place at a school is
refused. A school's teacher makes classes at the school, under the school's agreement.

## In the data

- One group of kind `no_school` per teacher, with one hidden `is_personal` school row that
  only carries the memberships. No page, token or API answer shows it.
- `class.last_used_at` is set on these classes only. It marks them, and the 90 days count
  from it.
- Capacities are the usual `teacher` and `pupil` with `school: null` and always a list of
  classes; the context token has `data: "no_school"`.
- Each pupil counts as a young child, because nobody knows their age: the Key Stage 2
  privacy notice, no leaderboards, rankings or sharing, `older: false`.
- Apps can't make classes or pupils or change PINs here (`403 use_ums_class_page`): the
  teacher does it on UMS's page, so no app handles a PIN.

## The pupil's sign-in

`pupil_login=class` on the authorization request shows the form. Keycloak looks up
`<class code>.<made-up name>`, e.g. `k7mnp2.red-goose`. Capitals, spaces and hyphens don't
matter. Wrong PINs lock the one account for a while, not the class. A 6-character class
code has no vowels, so it can't spell a word.

## Deletion

- **90 days after the class was last used** it is deleted with its pupils, checked with the
  retention sweep and not subject to `UMS_RETENTION_JOBS`: teacher and pupils were told.
  Used means a pupil gets or renews a context token, or the teacher opens the class in an
  app (its members) or in UMS. A teacher only signing in doesn't count.
- The teacher can delete a class, or one pupil (not the last one: that is the class).
- When the teacher's account is deleted, their classes and pupils go first.
- Every one writes a `removed` row to the apps' feed, also for pupils who never signed in
  ([17-retention-and-rights.md](17-retention-and-rights.md)).

## Our choices, for Leroy to confirm

- The text of the class agreement is a **draft** (version `2026-12-27-draft`).
- 40 pupils, 10 classes, PINs shown for an hour, and what counts as use.
- School staff need another email address for a class of their own.
- The Privacy Statement and pupil notices don't mention these classes yet. The pupil's
  notice has one added line about the teacher and the 90 days.
