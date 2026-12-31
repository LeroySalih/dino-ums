# The sign-up wizard: Pupil, and Pupil + Parent

Leroy, Dec 27 2026: when an app sends someone to UMS to sign up, it looks like a
set-up wizard, one question a screen. Code: `testbed/ums/src/wizard.js` (pages and
routes), `src/selfsignup.js` and `src/homeaccounts.js` (the accounts),
`public/js/wizard.js`, the `wz-` part of `public/css/signup.css`, migration
`041_sign_up_wizard.sql`, tests `test/wizard.test.js`.

**Only where the installation switches home accounts on**
([13-installations.md](13-installations.md)): a site admin
switches Pupil and Pupil + Parent on at `/admin/sign-in-flows`. With both off (how every
installation starts) `/signup` stays the page it was. An app gets the new account only
if that flow is ticked for it there. A sign-up from any other app is refused, also when
the flow is switched off half way, and no account is made (Leroy, Dec 30 2026).

People still come through the app's **Sign in**, then "Create an account" on the
sign-in page, so apps need no sign-up link of their own.

## Steps

`/signup` asks who the account is for: **Me** and **My child**; Me (with a class
link), My class and My school show greyed out (Leroy, Dec 27). My class opens
`/signup/class` where Teacher without a school is on
([22-teacher-without-a-school.md](22-teacher-without-a-school.md)).

| Pupil (13+) | | Pupil + Parent (under 13) | |
| --- | --- | --- | --- |
| 1 Who for | `/signup` | 1 Who for | `/signup` |
| 2 Age | `/signup/pupil` | 2 About you: name, email, Terms | `/signup/parent` |
| 3 Username | `/signup/pupil/username` | 3 Check your email | `/signup/parent/check` |
| 4 Email | `/signup/pupil/email` | 4 Your password | `/signup/parent/password` |
| 5 Password | `/signup/pupil/password` | 5 Child's username | `/signup/parent/child` |
| 6 Your data, one tick | `/signup/pupil/data` | 6 Child's password | `/signup/parent/child-password` |
| 7 Check your email | `/signup/pupil/check` | 7 Relationship, responsibility, Terms | `/signup/parent/agree` |
| Finished | `/signup/pupil/done` | Finished | `/signup/parent/done` |

- A parent who has an account signs in (`/signup/parent/signin`) and does only the
  child's steps, 5 in all. My account's "Set up an account for my child at home"
  opens the same steps.
- Home accounts start at 7 years old (Leroy, Dec 29 2026; before that, Year 3): the page for the child's username
  says so and has a box to confirm it, empty to start, for each child. The answer is not
  kept: UMS holds no ages or school years.
- The last step says what we keep, why and for how long, and links to the notice for
  ages 7 to 11, before the boxes. The words were approved by Leroy on Dec 28 2026
  (`WHAT_WE_KEEP` and `PERMISSION` in `src/homeaccounts.js`).
- A pupil's account is made at step 6 and works once the emailed link is opened. A
  parent's address is confirmed **before** their account is made, and only then
  can a child be added.
- The emailed link opens a page with a button. Opening it changes nothing by
  itself, because mail programs open links to check them. The waiting page asks
  `/signup/wizard-status` every few seconds and moves on by itself.
- At the end, "Go to <app>" opens the sign-in page with the username filled in.
  The parent is signed out first. The person types the password once: UMS can't
  sign them in to Keycloak itself.
- A child a parent set up reads a short notice at their first sign-in
  (`/account/welcome`) that says the parent can see their progress, with a link to
  the notice for ages 11 to 18 for an older child. My account
  says so for as long as it is true.

## What is kept while it runs

One row in `signup_wizard`, for two hours. What was typed is encrypted with a key
made from this browser's cookie, so the database alone (or a backup of it) can't
be read. The password is dropped as soon as the account is made. The age is never
written down. Expired rows are deleted every 10 minutes. The account's own limits
still apply (`tooMany`), and one sign-up sends at most five emails.

## No names, no leaderboards

No first name is asked of a pupil, or of a parent about their child. Home accounts
have no leaderboard, ranking or sharing settings (rule 5): `home` in
`GET /v1/me/school-settings` is always all `false`.

Nor can a home account add a name at Keycloak (Leroy, Dec 28 2026). Any Keycloak user can
change their name and email on Keycloak's own account pages, so UMS takes that right from
these logins as it makes them (`withoutAccountPages`), and from the ones made before each
time it starts (`closeHomeAccountPages`, tried again every 10 minutes until all are done).
`ProfileOnlyWhenAsked` in the Keycloak extension stops anyone opening "Update profile" with
`kc_action`. Names stored before are not deleted. A site admin can still correct a name.

## A parent ends their permission (rule 10)

`/account/children/<group>/end`: a page that says what happens, then one button.

1. The child's account is suspended, they are signed out of UMS and Keycloak, and
   their Keycloak login is disabled. If Keycloak can't be reached nothing changes.
2. The guardian link is revoked, which ends the agreement record. Apps see
   `archived` in the changes feed.
3. A paid plan is cancelled at Paddle. If Paddle can't be reached the permission
   still ends, and the parent is told to email us.
4. The parent is emailed with the date the data goes. Until then they can download
   it from My account.
5. 90 days later (`HOME_END_DAYS`) the account and home group are deleted, and
   apps see `removed` with the reason `parent_ended_permission`. This job is
   always on; `UMS_HOME_LAPSE_JOBS` is only about lapsed plans.

## Closing your own account (Dec 27 2026)

`/account/close` (`src/closeaccount.js`), linked from My account: for a parent, and for a pupil who
signed up alone. A page that says what happens, then one button.

1. The account is suspended (`account.closed_at`, `delete_after`, migration 048), they are signed out
   everywhere and their Keycloak login is disabled. If Keycloak can't be reached nothing is closed.
2. A parent's home children close with it, as if the parent had ended their permission. A link to a child at a
   school ends; the child's school account stays.
3. Any paid plan is cancelled, and one email says when the data goes.
4. 90 days later the account, its home group and its Keycloak login are deleted (always on). Apps see `archived` at once and `removed` with
   the reason `account_closed` later. Until then the username and email address can't be used again.

Anyone with a place in a school, a site admin, and a child a parent set up can't use the page; it says who to ask. If a
site admin switches a closed login back on, it is no longer due to be deleted. Children's accounts that closed with a parent's stay closed.

A child does not take over an account at 13 (Leroy, Dec 27 2026): the parent's stays the parent's, and
a pupil signing up alone gets a new one.

## Still open

- A school switch for asking a pupil's email when they join with a class link.
- Signing the person in at the end without the password, which needs a change in
  Keycloak.
- Before real pupils: Terms written for homes as well as schools, the signed DPIA
  and the legitimate interests assessment.
