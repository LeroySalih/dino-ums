# Installations (one UMS per country)

Leroy, Dec 20 2026: UMS runs as several country-specific installations, each
with its own server, database, Keycloak and backups (Saudi Arabia today, the UK
next). Where a company-wide GDPR design rule clashes with what one country's
installation does, the rule gets an **on/off switch per installation**. A
switch is never per school.

Switches are kept in one of two places (Leroy, Dec 27 2026).

**On the page, `/admin/installation`**, changed by a site admin with no redeploy:
the five ways in, by their standard names, and Teacher without a school, plus Pupil's youngest age and the
**school pick-list**.

| Way in | On | Off |
|---|---|---|
| **Guest** | people use an app with no UMS account | the same, refused. UMS can't stop an app by itself: each app reads the switch from `GET /v1/installation` (`flows.guest`) and must follow it. UMS's own pages stop mentioning guests |
| **Pupil** | a pupil of at least the youngest age makes an account alone | `/signup/pupil` answers 404 |
| **Pupil + Parent** | a verified parent sets up an account for a child under 13 | `/signup/parent` no longer sets up children |
| **Teacher** | pupils join by a class link, class code or pupil card | `/join`, `POST /v1/classes/join` and `POST /v1/classes/{id}/pupils` are refused (`403 teacher_flow_off`) in every school |
| **School** | a new school signs up, schools invite staff, the site admin makes users | `/signup/school`, sending and accepting invitations (also ones already sent) and "Make a user" are refused (`403 school_flow_off`) |
| **Teacher without a school** | a teacher makes a class of made-up names of their own ([22-teacher-without-a-school.md](22-teacher-without-a-school.md)) | `/signup/class`, new classes and new pupils in them are refused (`403 teacher_no_school_flow_off`) |

- **All of them are off in code in every country** (`PAGE_DEFAULTS` in
  `testbed/ums/src/installation.js`) until someone saves the page. `.env` has no
  say: `UMS_SELF_SIGNUP`, `UMS_SELF_SIGNUP_MIN_AGE`, `UMS_PARENT_HOME_ACCOUNTS`
  and `UMS_SCHOOL_PICK_LIST` are no longer read.
- **Off stops new people only.** Whoever already has an account still signs in,
  whichever way they came, and parents still look after their children's accounts
  and plans. A teacher can still answer a pupil who had already asked to join.
  (Our reading, for Leroy to confirm; until Dec 27 2026 Pupil and Pupil + Parent
  also stopped sign-ins.)
- **When a server that schools already use gets this version**, Teacher and School
  are off too, so class links and staff invitations stop until a site admin
  switches them on. Nobody who has an account is locked out.
- A new parent account (`/signup/parent`) needs School, Teacher or Pupil + Parent on.
- The saved values are the one row of `installation_settings` (migrations 042, 043
  and 044), so they are in the database backup.
- `scripts/preview.sh` switches them all on for the preview, unless the page was
  already saved there. `npm test` starts with Guest, Teacher and School on
  (`test/setup.mjs`); `test/all-flows-off.test.js` checks them off.
- Switching a way in on or off asks first and says what changes. Every save is in
  the audit log as `admin.installation.update`, with a warning sign. The Claude
  connector can't do it.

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
`GET /v1/installation`, with no sign-in. Site admins see them all at
`/admin/installation`.
