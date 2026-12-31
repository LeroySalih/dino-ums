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

- **Teacher without a school** at Site admin > Sign In Flows, for all apps, off everywhere to start
  ([13-installations.md](13-installations.md)). Off stops new teachers, classes and pupils,
  and no app takes the classes there are (Leroy, Dec 29 2026). Their PINs can still be changed.
- The same flow ticked for each app on that page (`app.no_school_classes`), also
  off to start. Any other app doesn't see these groups and answers `403 app_not_for_no_school`.
  A teacher who comes from such an app can't make an account, a class or pupils there (Leroy, Dec 30 2026).

## The teacher

1. The app's Sign in, "Create an account", "My class (I am a teacher)": `/signup/class`,
   then Keycloak's registration page with a checked email address.
2. `/account/classes`: the short data agreement. Accepting it is recorded in
   `class_agreement` (name, version, time, IP; it can't be changed, and is kept 6 years after the
   account goes). The text is version 3, approved Dec 28 2026, word for word. Its terms are for the UK.
   A new version has to be accepted before the teacher makes another class or adds pupils. The
   classes they have keep working, and the record of the version they accepted before stays.
   The same page has a separate box for product emails, which starts empty (company rule 4). The
   choice, its date and the words shown are in `product_email_choice`; no row means no. The
   teacher changes it on `/account/classes`. Nothing sends such emails yet: see "Before the first
   product email".
3. A class: name, optional year group, 1 to 40 pupils, at most 10 classes at a time.
4. The PINs, on the page and as a PDF, for one hour. They are kept sealed with a key that
   is only in the page's address (`class_pin_sheet`), so the database never holds a
   readable PIN. After that a teacher can only make new ones.

The teacher can also, at any time:

- **close the class code** when the class has finished, and open it again (`class.code_closed_at`).
  Closed: the pupils are signed out, their Keycloak logins are off, and `POST /v1/context` answers
  `403 class_code_closed`. Nothing is deleted, and the 90 days go on counting. The code never
  closes by itself, also when every slot is in use.
- **close their own account** (`closeOwnAccount`): see "Closing the account". If they use the account
  for something else too (a school, a child's account), it stays, and the page offers "Delete all my
  classes" instead, which deletes them at once (`deleteAllClasses`).

Anyone with a pupil's account, an unchecked email address or a staff place at a school is
refused. A school's classes are made by its school admins, under the school's agreement.

## In the data

- One group of kind `no_school` per teacher, with one hidden `is_personal` school row that
  only carries the memberships. No page, token or API answer shows it.
- `class.last_used_at` is set on these classes only. It marks them, and the 90 days count
  from it.
- Capacities are the usual `teacher` and `pupil` with `school: null` and always a list of
  classes; the context token has `data: "no_school"`.
- Each pupil counts as a young child, because nobody knows their age: a
  privacy notice of their own (`legal/<installation>/pupils-no-school.md`, the same text in each), no leaderboards, rankings or sharing, `older: false`.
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
- A closed account is deleted 90 days after the teacher closed it (below).
- Every one writes a `removed` row to the apps' feed, also for pupils who never signed in, and a
  deleted class writes one `class_removed` row, also with no pupils left
  ([17-retention-and-rights.md](17-retention-and-rights.md)).

An app that is unticked for these classes still gets the rows of every teacher who has used it, with their
pupils, also those who never signed in: it may hold work set for them (migration 049, `app.had_no_school_classes`).
An app that was never ticked gets nothing about these pupils unless one signed in to it.

Deleted data leaves UMS's own backups within 14 days: an hourly check deletes each backup shortly before it is 14 days old.

## Closing the account

Leroy, 28 Dec 2026: the account of a teacher without a school is deleted 90 days after they close it.

- At once: the teacher and all their pupils are signed out and can't sign in, in UMS, Keycloak or any
  app. Their accounts are `suspended`, so apps get an `archived` row for each (`login_suspended`). The
  teacher gets an email with the date.
- Each class still goes 90 days after it was last used. Nobody can use it any more, so that is
  never later than the account, and often sooner.
- After 90 days the class sweep deletes the account (`runClosedAccounts`), with any class still there and
  its pupils' logins. Apps get the usual rows, `class_teacher_removed` last. Always on, no preview.
- **If the teacher changes their mind**, they write to privacy@mr-salih.org. A site admin switches the
  login on again (`set_account_status`, active). That stops the deletion and lets the pupils back in
  (`reopenAccount`), except in a class whose code was closed and pupils switched off for another reason.
  Apps get a `restored` row for each. A class that has already gone can't come back. The teacher can't
  do it alone, because they can't sign in.
- The account columns `closed_at` and `delete_after` are the ones for home accounts that their owner closes
  (migration 048). A pupil's account has only `closed_at` set, which marks it as switched off with its teacher.
- `removePerson` refuses a teacher whose classes are still there unless the caller also deletes the
  pupils' Keycloak logins (`pupilLogins: true`), so no job can leave them behind.

## Before the first product email

The UK Privacy Statement promises these, and none is built. Don't send a product email until all of them are:

- sending itself, which reads `productEmails()` first and leaves out closed accounts;
- an unsubscribe link in every email, which works without signing in;
- somebody or something that handles unsubscribe@mr-salih.org;
- a do-not-email list that keeps only the email address after someone unsubscribes, also when their
  account is gone, and is checked before every email.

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
