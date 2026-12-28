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
   account goes). The text is version 2, approved Dec 28 2026, word for word. Its terms are for the UK.
   A new version has to be accepted before the teacher makes another class or adds pupils. The
   classes they have keep working, and the record of the version they accepted before stays.
   The same page has a separate box for product emails, which starts empty (company rule 4). The
   choice, its date and the words shown are in `product_email_choice`; no row means no. The
   teacher changes it on `/account/classes`. Nothing sends such emails yet: what does must read
   `productEmails()` first and put an unsubscribe link in every one.
3. A class: name, optional year group, 1 to 40 pupils, at most 10 classes at a time.
4. The PINs, on the page and as a PDF, for one hour. They are kept sealed with a key that
   is only in the page's address (`class_pin_sheet`), so the database never holds a
   readable PIN. After that a teacher can only make new ones.

The teacher can also, at any time:

- **close the class code** when the class has finished, and open it again (`class.code_closed_at`).
  Closed: the pupils are signed out, their Keycloak logins are off, and `POST /v1/context` answers
  `403 class_code_closed`. Nothing is deleted, and the 90 days go on counting. The code never
  closes by itself, also when every slot is in use.
- **delete their own account**, with their classes, pupils and logins (`deleteOwnAccount`). If they use
  the account for something else too (a school, a child's account), it stays and only the classes go.

Anyone with a pupil's account, an unchecked email address or a staff place at a school is
refused. A school's teacher makes classes at the school, under the school's agreement.

## In the data

- One group of kind `no_school` per teacher, with one hidden `is_personal` school row that
  only carries the memberships. No page, token or API answer shows it.
- `class.last_used_at` is set on these classes only. It marks them, and the 90 days count
  from it.
- Capacities are the usual `teacher` and `pupil` with `school: null` and always a list of
  classes; the context token has `data: "no_school"`.
- Each pupil counts as a young child, because nobody knows their age: a
  privacy notice of their own (`legal/pupils-no-school.md`), no leaderboards, rankings or sharing, `older: false`.
- Apps can't make classes or pupils or change PINs here (`403 use_ums_class_page`): the
  teacher does it on UMS's page, so no app handles a PIN.

## The pupil's sign-in

`pupil_login=class` on the authorization request shows the form. Keycloak looks up
`<class code>.<made-up name>`, e.g. `k7mnp2.red-goose`. Capitals, spaces and hyphens don't
matter. Wrong PINs lock the one account for a while, not the class. A 6-character class
code has no vowels, so it can't spell a word.

The page also shows the whole pupil notice, so a pupil can read it before the first sign-in.
UMS and the page hold the same words (a test compares them).

**Nobody can type a pupil's name or email address in Keycloak either.** By default every
Keycloak user can change those on Keycloak's own account pages. UMS takes that right away
from these pupils (`withoutAccountPages`), and `ProfileOnlyWhenAsked` in the extension stops
anyone opening the "Update profile" page with `kc_action`.

## No totals, no AI

These pupils are left out of UMS's activity totals (`activityTotals`), and apps are told the same
(`data_use` in `GET /v1/me/school-settings`; [06-rules.md](../integration/06-rules.md), 1a).

## Deletion

- **90 days after the class was last used** it is deleted with its pupils, checked with the
  retention sweep and not subject to `UMS_RETENTION_JOBS`: teacher and pupils were told.
  Used means a pupil gets or renews a context token, or the teacher opens the class in an
  app (its members) or in UMS. A teacher only signing in doesn't count, nor does an app reading
  the members with `?use=false`, for a list of every class. The sweep really deletes: there is no
  preview setting for it. With no such classes (the switch is off) it has nothing to do.
- The teacher can delete a class, or one pupil (not the last one: that is the class).
- When the teacher's account is deleted, their classes and pupils go first.
- Every one writes a `removed` row to the apps' feed, also for pupils who never signed in, and a
  deleted class writes one `class_removed` row, also with no pupils left
  ([17-retention-and-rights.md](17-retention-and-rights.md)).

Deleted data leaves UMS's own backups within 14 days: the nightly run deletes a backup on day 14.

## Before real pupils

The approved documents also ask for the legitimate interests assessment, a decision on
DPIA risk 7, and the 90-day deletion working. Until then the switch stays off on live.

## Decided in design rule 25 (28 Dec 2026)

- A pupil's sign-in locks after 5 wrong PINs: a minute at first, longer if the wrong tries go
  on. Only that pupil is locked, not the class. A new PIN from the teacher unlocks it at once.
- Made-up names come from a fixed list; nobody can type one.
- The teacher confirms their email address before they can make a class.
- The PDF itself says to keep it safe.

## Our choices, for Leroy to confirm

- 40 pupils, 10 classes, PINs shown for an hour.
- School staff need another email address for a class of their own.
