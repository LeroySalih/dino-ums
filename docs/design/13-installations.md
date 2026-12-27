# Installations (one UMS per country)

Leroy, Dec 20 2026: UMS runs as several country-specific installations, each
with its own server, database, Keycloak and backups (Saudi Arabia today, the UK
next). Where a company-wide GDPR design rule clashes with what one country's
installation does, the rule gets an **on/off switch per installation**. A
switch is never per school.

The switches are set in the installation's `deploy/.env` and read once when
UMS starts (`testbed/ums/src/installation.js`). `UMS_INSTALLATION` picks a
preset; any one switch can then be set on its own. A value UMS can't read
stops it starting, rather than quietly falling back.

| Switch | Setting | `sa` (default) | `uk` | GDPR rule |
|---|---|---|---|---|
| Pupil self sign-up | `UMS_SELF_SIGNUP` | off (schools only, Dec 5) | on | 10 |
| Minimum age for it | `UMS_SELF_SIGNUP_MIN_AGE` (13 to 18) | 13 | 13 | 10 |
| Parent home accounts (under-13s set up by a parent) | `UMS_PARENT_HOME_ACCOUNTS` | off | on | 7, 10 |
| School pick-list for self-signed-up pupils | `UMS_SCHOOL_PICK_LIST` | off | on | 18 |
| Admin connector (Claude, `/v1/admin`) on this data | `UMS_ADMIN_CONNECTOR` | on | off | 24 |
| Hosting and backup region checks | `UMS_REGION_CHECKS` | off | on | 9 |
| Data region | `UMS_DATA_REGION` | SA | GB | 9 |
| Where the server is / where backups go (declared) | `UMS_HOSTING_REGION`, `UMS_BACKUP_REGION` | unset | must be GB | 9 |

`UMS_FOOTER_TEXT` sets the message in the footer of UMS's own pages (plain
text). Unset, the footer says "mr-salih.org · data kept in" and the data
region's country, so it is right for each installation. The sign-in pages are
Keycloak's and keep their own footer.

With no settings at all an installation is `sa`, which is exactly what UMS did
before the switches.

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
- **Self sign-up on:** pupils of at least `UMS_SELF_SIGNUP_MIN_AGE` can make
  an account on their own at `/signup/pupil`, with no school or class
  ([21-sign-up-wizard.md](21-sign-up-wizard.md), [15-self-sign-up.md](15-self-sign-up.md)). Off: those pages answer 404,
  the sign-up start page doesn't mention them, and any home account already
  made can't get a context token (`403 self_signup_off`).
- **School pick-list on** (only matters with self sign-up on): a
  self-signed-up pupil may choose their school from a loaded list, and
  change or remove it, at `/account/school`; site admin sees counts for
  schools with 10 or more. Off: no page, no question, no report.
- **Parent home accounts on:** a verified parent can set up a home account for a child under 13 from their own account, and buy a plan for it ([18-gdpr-sign-up.md](18-gdpr-sign-up.md)). Off: no such page, and home accounts already made can't sign in to apps (`403 parent_home_accounts_off`).

Apps can read the switches (not the hosting details) from
`GET /v1/installation`, with no sign-in. Site admins see them all at
`/admin/installation` (read-only).
