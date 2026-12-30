# Sign-up in line with the company GDPR plan

Leroy, Dec 21 2026. Sources (the authority, in the GDPR folder on Google Drive):
"Company-wide design requirements" (27 rules, each with a Review check),
"GDPR findings and decisions" and "Children's Code findings and decisions".
Code: `testbed/ums/src/homeaccounts.js`, `src/schoolsignup.js`, changes in
`src/signup.js`, `src/selfsignup.js`, `src/schoolsettings.js`, `src/web.js`,
`src/caps.js`, `src/parents.js`, `src/billing.js`; migration
`033_gdpr_sign_up.sql`; tests `test/gdpr-sign-up.test.js`.

Built on the open GDPR day branches it changes: day 3 (school settings, PR 72),
day 6 (parent codes and records, PR 76) and day 7 (self sign-up, PR 74).

## Every sign-up route

| Who | Route | What UMS keeps | Switch |
|---|---|---|---|
| Guest | none: apps keep work in the browser | nothing (rule 27) | none |
| School pupil | class link `/join/<code>` or code at `/signup/join` | id, username (or school ID), password, the class; names only if the school asks, email only if the school records them and the pupil gives one | school settings "Ask for names", "Record pupils' email addresses" (both off for new schools) |
| Pupil 13+ alone | `/signup/pupil` | id, username, password, their own email address, the age check passed (method, age, time; never the answer), optional pick-list choice | Pupil, on the Sign In Flows page (off to start) |
| Parent | `/signup/parent` (Keycloak registration, email always verified) | email, name, verified time, Terms acceptance | none |
| Parent of a school pupil | the email the school sends ([24](24-parent-emails.md)); before that opens, `/account/link-child` with a single-use code, one per child | guardian link, parent acceptance record | school "Parent access" (on) |
| Child under 13 at home | `/signup/parent`, or `/account/children/new` from a verified parent account | child: id, username, password; one home group, guardian link and acceptance record per child | Pupil + Parent, on the Sign In Flows page (off to start) |
| Teacher, school already in UMS | school admin's invitation email | email, name, staff membership, Terms acceptance | school must be verified |
| Teacher, new school | `/signup/school` | the school (unverified), the teacher as school admin, the data agreement record | none |

## 1. What a class join asks for (rule 2)

The join page asks only for a username (or school ID) and a password. It never asks
for an email address and refuses one as the username (`400 email_not_offered`); no
setting changes that. Two school settings, in the school admin's "Privacy and
parents" section, both off for new schools: **Ask for names** (`school.join_ask_names`)
adds names to the join page (UMS drops names a form sends when it is off), and
**Record pupils' email addresses** (`school.pupil_emails`) lets school admins add one
for a pupil. Schools that were in UMS before keep asking for names.
Apps see the first under `join` in `GET /v1/me/school-settings`. A pupil with no
name shows to the teacher on Join requests as "Username: ...".

With email addresses on, the school page has a **Pupil emails**
section where a school admin adds, changes or removes one pupil's address
(`src/pupilemail.js`; audited as `person.email`, never with the address). It
refuses a login that is also staff, a parent or in another group, because
whoever reads the mailbox can choose the password. Pupils are not asked to
confirm the address, so a lesson never stops on it; UMS doesn't count it as
verified.

The address is for contact only, never a way to sign in (Leroy, Dec 30 2026). The pupil
signs in with their username or school ID. The sign-in page answers the address as one nobody
has, with the right password too: UMS marks the Keycloak user after it puts the address there
(`setContactEmailOnly`), and Keycloak's form checks the mark (`SuspendedAccountSignIn`).
Addresses recorded before then are marked when UMS starts (`markContactEmails`). Two kinds of
account are not affected: a login that is itself an email address (no username, such as
imported pupils and the test pupil p01), and a pupil who signed up alone.

### One account for school, another for home (Leroy, Dec 30 2026)

Only an account that is, or was, a pupil in the same school group can join a class with "Sign in and
join" or `POST /v1/classes/join` (`mayJoinAsPupil` in `src/classes.js`). Any other account is refused
(`409 separate_account_needed`) and the page offers a new account instead: a pupil who signed up alone,
a child whose parent made the account, a pupil of another school group, and every adult. Accounts that
joined before stay as they are, and a teacher can still let in one who was already waiting.

### Forgotten passwords (Leroy, Dec 23 2026)

Any account whose email address we hold can get a link to choose a new password.

| Account | "Forgot your password?" |
|---|---|
| Staff, parents, pupils 13+ who signed up alone, school pupils with an email (as the login or beside it) | Keycloak emails them a link; they can type the username or the email. An address the school recorded still works here, though it doesn't sign in |
| Child under 13 set up by a parent | "Did a parent make your account?" (`/signup/child-password`) emails the parent, who signs in and chooses the new password on the child's page. The page never says whether a username exists; one email in 15 minutes |
| School pupil with no email | Their teacher or school sets a new one |

Keycloak sends links only to the address on its own user, so UMS puts every
address there. `scripts/link-reset-emails.js` does it for older accounts.

## 2. Pupil self sign-up (rules 10, 18)

As built on day 7, plus: the account records **which age check** was passed
(`age_check_method = 'self_declared_age'`; `'self_declared_month_year'` before
Dec 27 2026; `age_check_min_age`, `age_check_at`), never the age typed. No name
is asked.
Under the age, the page points to a parent account where the installation has
parent home accounts on. Self-signed-up accounts have no school, class or
membership; the pick-list stores one directory id (no school, no membership),
removable at any time, counted only for schools with 10 or more. A home
account has no leaderboards, rankings or sharing, and nothing to switch them on
(rule 5, Dec 24).

Older pupils: UMS holds no ages, so `isOlderPupil` counts a school pupil as
older from **Year 9** (their year group, else their class's; unknown = no), a
13+ self sign-up as older, and a child set up by a parent as not.
`GET /v1/me/school-settings` returns `pupil: { older, older_from_year: 9 }`.

## 3. Under-13s at home (rules 5, 7, 10, 11, 13, 25)

- A parent signs up at `/signup/parent`. UMS refuses to finish unless Keycloak
  says the email is verified (`403 email_not_verified`), whatever
  `UMS_SIGNUP_REQUIRE_VERIFIED_EMAIL` says. `account.email_verified_at` is set,
  and kept up to date at every UMS sign-in.
- From `/account`, a verified adult (not a pupil's account) sets up a child:
  username, password, relationship, "I have parental
  responsibility", Terms and Privacy. Each child gets their **own home group**:
  the child is one person in it (`home_pupil`), the parent another with the
  `owner` and `billing` group roles and a guardian link
  (`confirmed_via 'home_account'`), plus a `parent_acceptance` record
  (`confirmed_via 'home_account'`, locked like the others). The parent is emailed
  each time. (`home_settings` is no longer used: all off for everyone.) So one parent account holds several children, each separate.
- **Nothing to buy in UMS** (Leroy, Dec 27 2026): home accounts are free, and prices come later, app by
  app, so `/account/children/<group>` has no "Buy a plan" any more. `POST /v1/groups/{id}/checkout` is
  unchanged for apps. The child's account can never start a payment (`billingCapacity` and `refusePupils`). Home groups can
  still buy that way after Pupil + Parent is switched off for new accounts.
- **The parent ends their permission** (`/account/children/<group>/end`): the
  child's sign-in stops at once, the agreement record is ended, a paid plan is
  cancelled, the parent is emailed, and the account and its data are deleted 90
  days later ([21-sign-up-wizard.md](21-sign-up-wizard.md)).
- **The words of the permission** (Leroy, Dec 28 2026) are in `PERMISSION` in
  `src/homeaccounts.js`: the box and the line under it. The record keeps their
  version (`parent_acceptance.permission_version`), so change the version when a
  word changes. Older records and links made with a school's code have none. New
  permission records have no IP address, for home accounts (Dec 28) and for links
  made with a school's code (Dec 29): they prove the permission without one. The
  record of the Terms (`legal_acceptance`) and the audit log keep theirs.
- **Paused in a dispute** (Leroy, Dec 28 2026). When someone says the adult who
  gave permission was not entitled to, a site admin pauses the account on the
  child's page (Site admin, People) and restarts it there. While it is paused
  (`"group".home_paused_at`) the child can't sign in, and no job, parent or site
  admin deletes the account, also when the parent ends their permission, closes
  their own account or stops paying. The parent can still end their permission;
  after the restart the account is then deleted on the date it already had, or
  at the next sweep if that has passed. The parent sees on their page that the account is
  paused. UMS emails nobody: the questions to both adults and the entry in the
  rights request log are done by hand.
- **90 days after a lapse.** When a home group's paid Paddle subscription has
  ended and none is active, the sweep emails the parent once (renew or
  download; no names or ids in it), then deletes the home group and the child's
  account at whichever is later: 90 days after the lapse, or 14 days after the
  reminder. A renewed plan stops it. The parent's account stays.
  `UMS_HOME_LAPSE_JOBS`: `preview` (default: reports only, sends nothing),
  `on`, `off`. The parent can download the child's UMS data from the child's page.
- Apps: a child's home account signs in like a self-signed-up pupil (only apps
  ticked "takes pupils who signed up on their own"), also after Pupil + Parent
  is switched off for new accounts.

### A child under 13 who signed up alone (rules 10, 13, 29; Leroy, Dec 29 2026)

UMS can't find these by itself: someone tells us. It breaks our terms, so a site
admin opens the pupil's page (Site admin, People) and presses "Suspend: the
pupil is under 13" (`src/underthirteen.js`, migration 058).

- Sign-in stops at once, here and in every app. **No email is sent.**
- At their next sign-in the child sees why (Keycloak theme,
  `dinoSuspendedUnder13`), and whom to email if it is a mistake. The page comes
  **only after the right password** (`SuspendedAccountSignIn` in the Keycloak
  extension), so nobody else learns the child's age.
- **The account, the work and the email address are kept for 90 days** (Leroy,
  Dec 29 2026). The address stays so that the pupil can reset their password if
  the account is unsuspended. Apps get `archived` with the reason `home_paused`,
  which tells them to keep the work until `restored` or `removed`.
- **Unsuspend** on the same page: the pupil signs in as before and finds their
  work, and nothing is deleted.
- **If nobody unsuspends it within 90 days**, the sweep for closed accounts
  (`runClosedAccounts`) deletes the account, and apps get `removed`.
- The work is not moved to a parent's account. A parent can make a new account.

### Emails to parents about a change (rule 25; Leroy, Dec 28 2026)

A site admin writes the email at Site admin, Emails to parents
(`/admin/parent-emails`, `src/parentemails.js`, migration 055), sees it exactly
as parents will, and sends it.

- **Small** change: starts at any time. **Important** change to the terms: the
  start date must be at least 30 days after the email. The page, the server and
  the database all refuse an earlier one.
- It goes to every parent with an open account who agreed to our terms, parents
  of school pupils too. A child made by a parent has no address, so the parent
  is told. Pupils who signed up alone, and staff, are not emailed from here.
- The list of parents is fixed when the email is sent. Someone who signs up
  later agrees to the terms of that day, so is not emailed.
- UMS sends in the background, one row per parent, so a restart only delays the
  rest and nobody is sent it again. A refused email is tried 5 times, 10 minutes apart; the page
  then counts it as failed, and a person must follow it up.
- Not built: putting the new terms live on the start date. That is still a
  deploy with a new version, which asks everyone to agree at their next sign-in.

## 4. Parents of school pupils (rule 11)

Unchanged from day 6 (single-use code per pupil sent by the school, the school
lists and removes links), plus parents can now make their own account first
(`/signup/parent`); before, `/account/link-child` needed an account UMS had no
way to create. One account uses one code per child; each link has its own
acceptance record (tested).

## 5. A teacher signs up a new school (rules 11, 25)

`/signup/school`: the school's name, website and town, the teacher's full name
and role, the data agreement version shown, "I am authorised to sign this data
agreement for the school", Terms and Privacy. Then Keycloak registration (or
sign-in) with a school address: free mail domains are refused
(`school_email_required`) and the address must be verified. UMS makes the
group, the school (`verification 'unverified'`, `access_rules 'on'`, email
domain and confirmed contact from the verified address, `signed_up_by_account`),
the teacher's `school_admin` membership, and signs the agreement at once
(`school_agreement`: signer account and person, name, role, version, time, IP,
`signer_authorised`; locked by migration 032). The teacher lands on the school
page. Until Leroy verifies it, invitations, classes and join codes are refused
(`school_not_verified`), as for any unverified school.

## Open for Leroy

- Existing schools keep "Ask for names" on (their join page as before). Say if
  they should start off instead.
- Pupils whose accounts a teacher or site admin makes (pupil cards, CSV) still
  need names; only class joins changed.
- Plans and prices for home accounts: any paid plan with a Paddle price can be
  bought for a home group now. Home plans aren't defined yet.
- New schools signing up don't alert Leroy yet: they show in Site admin,
  Schools, filter unverified (PR 78's alerts could carry it once merged).
