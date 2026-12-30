# Bulk exports and warning signs in the audit log (GDPR day 4)

Leroy's company-wide GDPR design rules 14 and 15 (20 Dec 2026), built as "day 4". Code:
`testbed/ums/src/exports.js`, `src/alerts.js`, `src/web.js` (pages), migration
`037_export_links_and_alerts.sql`, Keycloak client `ums-export`.

## Rule 14: every bulk export is an emailed single-use link with a second factor

A bulk export is a copy of many people's data: a school admin's export of the whole school, or a
teacher's export of their classes. (Anyone's export of their own data, `/account/my-data.json`,
is not a bulk export and is unchanged.)

1. **Ask.** School admin: school page, Export, "Email me an export link". Teacher: My account. The
   old direct download `/school/<id>/export.json` now answers 410 with a link to the Export page.
2. **Email.** UMS emails a link to the person's own account address, which must be on the school's
   email domain when the school has one. The email never carries a file. Only the hash of the
   link's token is kept (`data_export`, kind `school` or `teacher_classes`).
3. **Open.** The link works once, for 24 hours, and only for the account that asked. Before it
   opens, the person signs in again (`/account/confirm`) through Keycloak's `ums-export` client,
   whose own flow ("export sign-in") always asks for the password **and** an authenticator app
   code; someone with no authenticator app sets one up there and then. UMS checks the ID token's
   audience is `ums-export` and marks the session (`web_session.mfa_at`); the link opens only
   within 10 minutes of that sign-in (`UMS_EXPORT_MFA_MINUTES`). Other sign-ins are not changed.
4. **Download.** The file is made at that moment and never stored on the server. A school export
   still needs its asker to be a school admin, and in a trust holds only that school's people, classes and records (Dec 30 2026); a teacher's leaves out classes they no longer teach.
   - **Apps' work (29 Dec 2026).** First UMS asks each app with an export address (`app.export_url`, Site
     admin > Apps) for its part, with a signed request for that app only (`src/appexports.js`; the contract is in
     `docs/integration/04-api.md`). Answers go to a temporary file that has no name and is gone when
     it is closed, because pupils' drawings can be large. If an app doesn't answer or breaks off, nothing
     is downloaded, the page says which app, and the link still works. The person can choose to go without that
     work: the file and the audit log then say what is missing. The app's own code never decides who may export.
5. **Tell the school.** Every download is emailed to all of the school's active admins: who
   (role and first name with family initial), what (whole school or how many classes), when, and
   whether it was flagged as unusual.
6. **Delete on expiry.** The server deletes link rows once they have expired, used or not
   (hourly, `sweepExports`). The audit log keeps the record.
7. **Alert on unusual exports.** See rule 15: a second export from one school in 24 hours, whoever
   asks, or any by an account under 7 days old is flagged high and alerted at once. Requests are
   counted with requests and downloads with downloads, so asking for one export and downloading it
   is one export. The school's id is kept in the audit row (`after.school_id`).

`UMS_EXPORT_MFA=off` turns the second factor off, only for a stand-in without the `ums-export`
client. On a realm made before this change, run `deploy/scripts/set-export-mfa.sh` once (the
preview script runs it itself).

## Rule 15: warning signs, instant alerts, heartbeat

Every audit row goes through `flagFor()` as it is written (`audit()` in `src/people.js`), and can
be flagged `warn` (listed in site admin) or `high` (also alerted at once):

| Warning sign | Flag |
|---|---|
| Bulk export asked for or downloaded | warn |
| ...by an account under 7 days old, the 2nd from one school in 24 hours, or a 4th by one account across schools | high |
| People read in 3 or more schools by one account within an hour (cross-school reads) | warn |
| Someone refused a class, pupil, school or group at a school that is not theirs (`access.cross_school`) | high; warn for more by the same account within 10 minutes |
| A school's breach contact changed | warn |
| Who, or which app, can see pupils' data changed (rules, field groups, app permissions) | warn |
| A backup was restored (`restore.deleted_again`) | warn (high if someone could not be deleted again) |
| Refused site admin sign-in | warn |
| UMS sign-in from an address not seen for that account in 90 days | warn (high for a site admin) |
| One action changing 25+ people or rows | warn (200+: high) |
| One person changing 25+ pupils' details in an hour | warn (200: high) |
| One person clearing details for more than 30 pupils in 10 minutes | high |
| Retention deletes, clean-up scripts, pupil data rules switched off, a canary used | high |
| More than 30 pupils deleted, archived or moved by one person in 10 minutes | high |
| 20 or more failed sign-ins from one address across 5 or more usernames in 10 minutes | high, once an hour for each address |
| An app that has not read the archived accounts for 24 hours | high, once until it reads them again |
| No heartbeat for 30 minutes | high |
| An account locked after wrong sign-ins | warn (high for staff or a site admin) |
| Keycloak's settings or accounts changed other than by UMS | high |
| Keycloak's events not copied for 24 hours | high |

- **Alerts.** Every 30 seconds the server sends any high flags not yet sent to every channel that
  is set up: ntfy (rule 26, below), an email to `UMS_ALERT_EMAIL` (several addresses get one each) and/or one JSON POST to
  `UMS_ALERT_WEBHOOK`: ids, times, actions and reasons only, never names or emails. With none set
  they wait unsent, are written to the server log once, and Site admin > Installation says so. If every channel that is set fails, they are kept and tried again;
  if one works, the others' failures are only logged.
- **ntfy (rule 26, 22 Dec 2026).** `UMS_NTFY_URL`, `UMS_NTFY_TOPIC` and `UMS_NTFY_TOKEN` point at our
  own ntfy on the dashboard server. UMS refuses the public ntfy.sh, a server without a token, and
  plain http to another machine. A message lists at most 8 events and links to the audit log, which
  needs sign-in. The heartbeat gap and canaries go the same way. `scripts/test-alert.js` sends a
  test on every channel. The ntfy server itself is `deploy/ntfy/`: its own container on prod-uk for
  now, to move to a separate dashboard server before real pupil data goes in (Leroy, 22 Dec 2026).
- **Straight to ntfy (Leroy, 22 Dec 2026).** UMS publishes to ntfy itself. This differs on purpose
  from the breach detection spec (UMS-2, DASH-4), where UMS tells the dashboard and only its notify
  service publishes. So UMS holds its own write-only token for its own topic.
- **New schools (Leroy, 22 Dec 2026).** A school signing up (`signup.school`) is sent on the same
  channels at normal priority, with its id and a link to its site admin page, because it can't do
  much until it is verified. It is not a warning sign, so it has no flag in the audit log.
- **Heartbeat.** The server writes a `system.heartbeat` row when it starts and every 15 minutes (a
  failed one is tried again each minute). No heartbeat for 30 minutes is a high alert, in three ways:
  1. UMS runs but can't write its log: it alerts straight to the channels, without the log.
  2. UMS was down: when it is back, its first heartbeat is flagged high with the length of the gap.
  3. UMS is down now: it can't tell anyone itself, so the dashboard app must watch `GET /health` and
     alert when `audit.ok` is false, `audit.last_heartbeat_at` is 30 minutes old, or `/health` has
     not answered for 30 minutes.
- **Pupils deleted, archived or moved (28 Dec 2026).** Triggers (migration `052_rule_15_alerts.sql`)
  note each pupil in `pupil_change` when their place at a school ends, is suspended or is deleted,
  when they are taken out of a class, or when their login is switched off. `audit()` puts the
  person who did it on those notes in the same transaction, and counts different pupils in the last
  10 minutes. So it covers one big action, many small ones, and any new page. Copying pupils into a
  class takes them out of none, so it doesn't count. Jobs that delete on a schedule have no person.
- **Failed sign-ins (28 Dec 2026).** Counted as Keycloak's events are copied, so within about a
  minute. `failed_sign_in` keeps the address, the time and the Keycloak user id; for an unknown
  username it keeps a hash made with a key that is never stored. A whole school often shares one
  address, so a class that struggles to sign in can set this off.
- Both tables only count the last minutes; rows are deleted after a day.
- **Apps that stop syncing (28 Dec 2026).** `app.changes_read_at` is when the app last read
  `GET /v1/apps/changes`. Checked every hour for approved apps that people use and that keep personal
  data. Site admin, Audit log, lists the apps that are overdue now.
- **Where to see them.** Site admin, Audit log: a "Warning signs" filter and column, and a line
  saying whether the log is writing. The admin connector's `audit_log` tool takes `flag`
  (`any`, `warn`, `high`). Heartbeat rows are not listed unless flagged.

## Keycloak's events (28 Dec 2026)

The "Breach detection process" (UMS-6) wants Keycloak's user and admin events kept as long as the
audit log, or copied into it before they expire. Keycloak deletes them after 30 days
(`SavedEvents.java`), so `src/keycloakevents.js` copies them every minute (migration
`050_keycloak_events.sql`), as `keycloak.login`, `keycloak.login_error`, `keycloak.admin_change` and so on.

- **Copied:** the kind of event, account id (or Keycloak id), app, time, IP address, error code; for
  an admin change, the operation and the path (ids).
- **Never copied:** the username typed, because people type names and email addresses there. Keycloak
  itself still has it for the 30 days.
- After a wrong password the account is only the target, never the actor.
- Each event's id is unique in the log (`source_id`), so none is copied twice. The first run copies
  everything Keycloak still has.
- **The admin console.** Keycloak's own admin realm (`master`) is saved and copied the same way, as
  `keycloak.console_login`, `keycloak.console_admin_change` and so on (migration
  `053_keycloak_console_events.sql`). All but signing out are high alerts: UMS-1 says so for admin
  sign-ins and changes, and it does the job of UMS-6's email to the administrator on sign-in errors
  and credential changes. So Leroy's own console sign-ins, and scripts that sign in with a console
  admin's password, alert too. UMS reads these events at `/realms/mrsalih/saved-events/console/`
  (`SavedEventsResource.java`), which answers only to UMS's own service account.
  Five wrong passwords lock a console login for 1 to 15 minutes (UMS-6, `ConsoleLock.java`); the lock
  itself is a high alert too.
- **Nothing is deleted before it is copied.** A server from before 28 Dec 2026 kept its events for
  ever. Keycloak's own clean-up runs 15 minutes after it starts, whether or not UMS could copy, so
  the 30 days are only set once UMS has copied everything and says so (`SavedEventsResource.java`).
- Copied rows don't count for the heartbeat, and are listed in site admin only when flagged or when
  the filter asks for `keycloak.`.

## Not done here

- Teachers asking from inside an app (DINO) still use UMS's My account page.
- Alerts by text message, and a daily digest of warn flags.
- The dashboard app watching `/health` (above) is set up in the dashboard, not here.
