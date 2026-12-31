# Installations (one UMS per country)

Leroy, Dec 20 2026: UMS runs as several country-specific installations, each
with its own server, database, Keycloak and backups (Saudi Arabia today, the UK
next). Where a company-wide GDPR design rule clashes with what one country's
installation does, the rule gets an **on/off switch per installation**. A
switch is never per school.

Switches are kept in one of two places (Leroy, Dec 27 2026).

**On the page, Site admin > Sign In Flows (`/admin/sign-in-flows`)**, changed by a site admin with no redeploy
(Leroy, Dec 29 2026; they were on the Installation page before). It is a matrix: a row for each flow, a column
for **All apps**, and a column for each app. Pupil's youngest age and the **school pick-list** are below it.

- **All apps on allows a flow.** It switches it on in no app: each app has its own tick.
- **All apps off is off in every app**, whatever its tick says. The ticks are kept for later.
- So a flow works in an app only where both are on (`flowWorks()` in `src/installation.js`). Every flow
  but Guest also needs the app to be approved, and School also needs the school to switch the app on.
- **Off stops everyone who uses that flow**, also people who already have an account (Leroy, Dec 29 2026;
  until then off stopped new people only). `POST /v1/context` refuses them: `school_flow_off`,
  `app_not_for_self_signup` or `app_not_for_no_school`. A context token already given out works until it
  expires (15 minutes at most). UMS's own pages stay open to them: their account, export and closing it.
- **A sign-up that arrives from an app where its flow is off is refused, and no account is made** (Leroy, Dec 30
  2026: "it should be refused by UMS"). The person came from an app if the page has `?app=`, or the request is an
  app's own. The page says "<App> isn't open for sign-up yet" (`appRefuses()` in `src/installation.js`,
  `signupRefused()` in `src/signup.js`), and shows the app's other ways in if it has any.
  - It is checked on every page and form, and once more in the transaction that makes the account, class or
    place (`requireAppFlow()`), so switching a flow off stops a sign-up that is half way. A login Keycloak has
    already made for it is deleted (`dropNewLogin()` after Keycloak's own registration page).
  - It holds for every flow: a teacher sent by such an app makes no account, class or pupils, but can still look
    after the classes they have.
  - It also holds for an app that is switched off, not approved, or keeps no personal data.
  - Signing in to an account they already have still works, and so do UMS's own pages opened with no app in the
    address, such as a class link: those follow All apps only.
- UMS is the only place these are set. Apps have no switches of their own for them; each reads its answer from
  `GET /v1/installation?app=<app code>`, and treats no answer as every flow off (both Leroy, Dec 29 2026).
- An app that keeps no personal data signs nobody in, so it has only Guest.
- The app's ticks are columns of `app` (migration 059): `guest`, `self_signup` (Pupil), `parent_home_accounts`,
  `teacher_flow`, `school_flow`, `no_school_classes`. They start off. Migration 059 kept School and Teacher on only for
  an app a school already used, on a server where that flow was on, and gave Pupil + Parent the old
  "takes accounts made at home" tick.
- **When a server that schools already use gets this version** with School off, nobody from a school can sign in to
  an app until a site admin switches School on for all apps and ticks each app.

| Way in | On | Off |
|---|---|---|
| **Guest** | people use an app with no UMS account | the same, refused. UMS can't stop an app by itself: each app reads its answer from `GET /v1/installation?app=<app code>` (`flows.guest`) and must follow it. UMS's own pages stop mentioning guests |
| **Pupil** | a pupil of at least the youngest age makes an account alone | `/signup/pupil` answers 404 |
| **Pupil + Parent** | a verified parent sets up an account for a child under 13 | `/signup/parent` no longer sets up children |
| **Teacher (joining a school's class)** | pupils join by a class link, class code or pupil card | `/join`, `POST /v1/classes/join` and `POST /v1/classes/{id}/pupils` are refused (`403 teacher_flow_off`) in every school. After joining, a pupil signs in with School |
| **School** | a new school signs up, schools invite staff, the site admin makes users | `/signup/school`, sending and accepting invitations (also ones already sent) and "Make a user" are refused, and no app signs in a school's people (`403 school_flow_off`) |
| **Teacher without a school** | a teacher makes a class of made-up names of their own ([22-teacher-without-a-school.md](22-teacher-without-a-school.md)) | `/signup/class`, new classes and new pupils in them are refused (`403 teacher_no_school_flow_off`), and no app takes the classes there are. One nobody uses for 90 days is still deleted |

- **All of them are off in code in every country** (`PAGE_DEFAULTS` in
  `testbed/ums/src/installation.js`) until someone saves the page. `.env` has no
  say: `UMS_SELF_SIGNUP`, `UMS_SELF_SIGNUP_MIN_AGE`, `UMS_PARENT_HOME_ACCOUNTS`
  and `UMS_SCHOOL_PICK_LIST` are no longer read.
- A new parent account (`/signup/parent`) needs School or Pupil + Parent on, for all apps and for the app the parent came from. Parents
  of a school's pupils come under School and have no switch of their own (rule 37, Dec 30 2026); a parent code needs no flow, because
  the parent already has an account.
- The values for all apps are the one row of `installation_settings` (migrations 042, 043
  and 044), so they and the apps' ticks are in the database backup.
- `scripts/preview.sh` switches them all on for the preview, unless the page was
  already saved there. `npm test` starts with Guest, Teacher and School on
  (`test/setup.mjs`); `test/all-flows-off.test.js` checks them off.
- Saving asks first and says what changes, app by app, with a reminder of rule 27 where Guest goes on. Every save is in
  the audit log as `admin.installation.update`, with a warning sign. The Claude
  connector can't do it, for all apps or for one.

**In the installation's `deploy/.env`**, read when UMS starts: the admin connector
and the region checks, because they protect the data itself. The page only shows
them. `UMS_INSTALLATION` picks a preset; any one switch can then be set on its
own. A value UMS can't read stops it starting, rather than quietly falling back.

| Switch | Setting | `sa` (default) | `uk` | GDPR rule |
|---|---|---|---|---|
| Guest | page | off | off | 27 |
| Teacher, School | page | off | off | |
| Teacher without a school | page | off | off | 25 |
| Pupil (signs up alone) | page | off | off | 10 |
| Minimum age for it | page (13 to 18) | 13 | 13 | 10 |
| Pupil + Parent (under-13s set up by a parent) | page | off | off | 7, 10 |
| School pick-list for self-signed-up pupils | page | off | off | 18 |
| Admin connector (Claude, `/v1/admin`) on this data | `UMS_ADMIN_CONNECTOR` | on | off | 24 |
| Hosting and backup region checks | `UMS_REGION_CHECKS` | off | on | 9 |
| School pilots before a school is checked | `UMS_SCHOOL_PILOTS` | on | off | 25 |
| Data region, which is also the country and gives the time zone | `UMS_DATA_REGION` | SA | GB | 9, 35 |
| Where the server is / where backups go (declared) | `UMS_HOSTING_REGION`, `UMS_BACKUP_REGION` | unset | must be GB | 9 |

`UMS_FOOTER_TEXT` sets the message in the footer of UMS's own pages (plain
text). Unset, the footer says "mr-salih.org · data kept in" and the data
region's country, so it is right for each installation. The sign-in pages are
Keycloak's and keep their own footer.

With no settings at all an installation runs with the `sa` switches and every way in
off, but tells apps that **no country is set** (`country: null` in `GET /v1/installation`), so
that they show pupils the UK notice about answers and Childline (rule 35). Always set `UMS_INSTALLATION`.

New accounts for a school's staff and pupils get the school's country, not a fixed one.

## What each switch does today

- **Admin connector off:** every `/v1/admin` call is refused with
  `403 admin_connector_off` before its token is read, so the Claude connector
  gets nothing. UMS's own site admin pages (`/admin`) still work: they don't
  go through `/v1/admin`. A preview or test installation of a country with the
  connector off can set `UMS_ADMIN_CONNECTOR=on`, because its data is made up.
- **Region checks on:** UMS will not start unless `UMS_HOSTING_REGION` and
  `UMS_BACKUP_REGION` are both the data region. The deploy then fails its
  health check and rolls back, so a server or backup target in the wrong
  country can't go live by mistake. (Leroy still declares them: UMS can't see
  where its own server is.)
- **Pupil on:** pupils of at least the youngest age can make
  an account on their own at `/signup/pupil`, with no school or class
  ([21-sign-up-wizard.md](21-sign-up-wizard.md), [15-self-sign-up.md](15-self-sign-up.md)). Off: those pages answer 404
  and the sign-up start page doesn't mention them.
- **School pick-list on** (only matters with Pupil on): a
  self-signed-up pupil may choose their school from a loaded list, and
  change or remove it, at `/account/school`; site admin sees counts for
  schools with 10 or more. Off: no page, no question, no report.
- **Pupil + Parent on:** a verified parent can set up a home account for a child under 13 from their own account, and buy a plan for it ([18-gdpr-sign-up.md](18-gdpr-sign-up.md)). Off: no such page.

Apps can read the switches (not the hosting details) from
`GET /v1/installation`, with no sign-in. Site admins see them at `/admin/sign-in-flows` and
`/admin/installation`.
