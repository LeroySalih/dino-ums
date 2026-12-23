# Pupil self sign-up and the school pick-list

GDPR day 7 (Leroy, Dec 20 2026). GDPR design rules 10 and 18. Code:
`testbed/ums/src/selfsignup.js`, migration `031_self_signup.sql`, tests
`test/self-signup.test.js`.

**Only where the installation switches it on** ([13-installations.md](13-installations.md)).
The Saudi installation (the default, `UMS_INSTALLATION=sa`) has both switches
off and stays schools only, exactly as before: `/signup/self` and
`/account/school` answer 404, the sign-up start page doesn't mention them, and
no app takes home accounts. The UK preset has both on.

## Self sign-up (rule 10)

1. **Age** (`/signup/self`). The pupil picks the month and year they were born.
   The page is neutral: nothing is chosen first and it doesn't say what age is
   needed. They are old enough once the whole month they turn
   `UMS_SELF_SIGNUP_MIN_AGE` (13 to 18, default 13) in has passed, so never too
   early and at most a month late. **The answer is not kept** anywhere (rule 2:
   UMS holds no ages or dates of birth): passing only opens a one-hour sign-up
   session that records that the check was passed.
2. **Under the age**: "You can't make an account on your own yet. Ask a parent
   or carer, or your teacher." The browser gets a cookie (`ums_self_no`, one
   day, holds only `1`) so it can't simply go back and pick another year.
3. **Account** (`/signup/self/account`): first name only, a username (3 to 30
   letters, numbers, - or _, never an email), **their own email address** (required, rule 10, Leroy Dec 22 2026), a password, and the Terms and
   Privacy box (recorded with context `self_signup`). Keycloak gets the username,
   email, first name and password, and emails a link to confirm the address at
   the first sign-in. The address is only for the account: setting it up,
   a new password, a security warning, the warning before an unused account is
   deleted. An address that already has an account is refused (`email_taken`).
4. UMS makes the account (`self_signed_up_at` set, `country_code` = the
   installation's data region), a **`home` group** of their own and one person in
   it. No school, class, membership or guardian: self-signed-up accounts hold no
   school or class data.

The method of age check is a **self-declared month and year** until Leroy
decides another (the GDPR doc says "method still to be decided").

### Apps

Apps take self-signed-up pupils only when the site admin ticks **"Takes pupils
who signed up on their own"** on `/admin/apps` (column `app.self_signup`; the
connector and `PUT /v1/admin/apps/:code` take `self_signup` too, refused with
`409 self_signup_off` on an installation with it off). Each app decides whether
that is free or paid; anything paid is bought by an adult (rule 7, day 6).

`POST /v1/context` for a home account: one cap `{ "r": "home_pupil" }`,
`data: "home"`, no school agreement needed. Refused with
`403 app_not_for_self_signup` for an app that isn't ticked, and
`403 self_signup_off` if the installation later switches self sign-up off.
`GET /v1/me/groups` lists the home group (`kind: "home"`, no schools),
`GET /v1/me/apps` the ticked apps they use. Apps keep their settings private by
default (rule 4).

### Not built here

- Under-13 home accounts from a verified parent: built Dec 21, see
  [18-gdpr-sign-up.md](18-gdpr-sign-up.md). The age check is now recorded on the
  account (method, age, time; never the answer) and the first name is optional.
- The older-pupil notice and settings from Year 9 apply to school pupils (day 8).
- Deleting unused home accounts (retention, day 5).

## School pick-list (rule 18)

Only for self-signed-up pupils, only with `UMS_SCHOOL_PICK_LIST` on.

- The list is `school_directory`: schools of the installation's country from a
  public list, loaded with `scripts/load-school-directory.js` (our CSV columns
  `ref,name,town,status`, or the UK's Get Information About Schools download).
  They are not UMS schools and hold no people. Closed schools stay off the list.
- After sign-up the pupil sees one plain, optional line: "If you like, you can
  tell us your school, so we can tell your school about the apps. It's up to
  you, and you can remove it any time." No other prompts, no nudging.
- `/account/school` (signed in): search by name (the words only search the list
  and are never kept), choose one, change it, or **remove it** (the row is
  deleted). Only a list id is ever saved, never typed text. The choice is in
  the pupil's own data download.
- Site admin, **Installation** page: counts per school, **only for schools 10
  or more pupils chose**, and nothing about who. The company contacts the
  school, never the pupil. IP addresses are never used for location or
  marketing.
