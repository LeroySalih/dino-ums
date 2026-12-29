# School data agreements, verification and approved apps

Status: **built** (Dec 5 2026). The Saudi agreement **text is a placeholder**
(`testbed/ums/legal/sa/school-agreement.md`, version `placeholder-2026-12-05`):
on the Saudi server the real data processing agreement is not written yet, and
signing the placeholder makes an **interim** agreement. The UK server has the
real one since 28 Dec 2026 (`legal/uk/school-agreement.md`, version 5).

Leroy's principle (Dec 5): every app either holds **no personal data**, or
works **under a school's data agreement** (the school is the controller,
mr-salih.org the processor).

## The agreement

| What | Where |
|---|---|
| Table | `school_agreement` (migration `011_school_agreements.sql`) |
| Rules | `testbed/ums/src/agreements.js` |
| Text | `GET /legal/school-agreement` (from `legal/<installation>/school-agreement.md`; the UK has the real text since 28 Dec 2026, Saudi Arabia still a placeholder; front matter `version`) |
| App API | `testbed/ums/src/schools.js` |
| School admin pages | `/school/<school id>` (`src/web.js`) |

- An agreement belongs to a **school group** (a standalone school is a group
  of one). It records the version, who signed (account, person, the name they
  typed, their role), how (`online` on the school page or in an app,
  `recorded` by Leroy for a signature made elsewhere), when, and when and why
  it ended. The signer's name stays in UMS: the admin API shows only role and
  short name.
- **No fixed term** (Leroy, Dec 5): an agreement runs until the school or
  mr-salih.org ends it. Signing again replaces the one in force.
- `is_interim` is set for a placeholder version. When the real text has a new
  `version`, school admins see "a new version is ready" (`needs_new_version`).
- **BISAK** (Leroy, Dec 5 05:38): Leroy records an interim agreement with the
  admin tool `record_school_agreement` before this goes live, and BISAK signs
  the real one when it exists.

### Data states (per group)

| State | When | What works |
|---|---|---|
| `none` | never signed | Staff sign in, set up the school, invite staff, make classes, sign. **No pupil features**: pupils and parents get `403 school_agreement_required` from `POST /v1/context`; class joins, join approvals and pupil cards are refused; the join page says the class is not open yet. |
| `active` | an agreement is in force | Everything. |
| `pilot` | never signed, but a school in the group runs a pilot that has not reached `pilot_until` | Everything, as if signed (see Pilot schools). |
| `read_only` | the last agreement ended less than 12 months ago (`UMS_READ_ONLY_MONTHS`) | Everyone signs in; the context token says `data: "read_only"` and apps must not write. UMS refuses new classes, joins, approvals, pupil cards, invitations and switching apps on (`403 school_read_only`). Exports work. |
| `expired` | over 12 months after the end | Nobody signs in (`403 school_data_expired`); due for deletion. |

A new agreement at any time before deletion makes the group `active` again
with everything as it was. A paid plan ending is billing only: the group
drops to the free plan and its data state does not change.

Every context token carries `data` (`active`, `pilot`, `none` or `read_only`), and
`GET /v1/me/groups` shows `data_state` and `read_only_until` per group.

### Deletion after the read-only time

`src/retention.js`: every 6 hours (`UMS_RETENTION_SWEEP_HOURS`) the server
deletes each `expired` group with everything in it (schools, classes,
people, memberships, guardian links, invitations, activity, plans,
agreements, switched-on apps), using the same deletion as the solo-space
cleanup. A login goes only if the account has no person in another group; a
platform admin's login is always kept, and Keycloak users of deleted logins
are deleted too. The audit log is kept, with one `retention.delete` row per
group (ids and counts only). Each group is re-checked under a lock first, so
an agreement signed at the last minute stops it.

Preview or run it by hand: `docker compose exec ums node scripts/retention.js`
(preview) and `... --confirm`. `UMS_RETENTION_AUTO_DELETE=false` stops the
automatic sweep.

`UMS_REQUIRE_SCHOOL_AGREEMENT=false` turns the `none` gate off (not used:
Leroy chose the interim agreement for BISAK).

## Pilot schools

Leroy, Dec 5 2026: pilot is a **school-level** setting, not a class setting.
`school.rollout` is `pilot` or `school_wide` (default), and
`school.pilot_until` is the pilot's last day (the installation's date; empty = no end).

Pilots exist only where the installation allows them (`UMS_SCHOOL_PILOTS`): on in Saudi Arabia, **off in the UK**,
where a school is checked before it has any pupils (GDPR rule 25). Where they are off, site admin has no pilot
form (`403 pilots_off`), and a pilot saved earlier opens nothing.

While a school's pilot runs:

- the whole school works as normal: every class, every pupil and parent,
  all staff;
- the school does not need to be verified yet (it counts as open for
  invitations, classes, joins and sign-in);
- no data agreement is needed: the group's data state is `pilot`, and pupil
  features work as if an agreement were in force.

When the pilot ends (the day after `pilot_until`), the usual rules apply: the
school must be verified and have a data agreement in force. Once it is, the
school just carries on: same classes, same pupils, same data. Nothing moves.
If the pilot ends before that, pupil features stop (state `none`) until the
school is verified and signs; no data is deleted.

BISAK (Senior) is set to pilot until 30 June 2027.

Leroy sets the status with the connector tool `set_school_rollout`
(`rollout`, `pilot_until`). `/account` and the school admin page show
"Pilot until 30 June 2027 · …". `GET /v1/me/classes` and `GET /v1/me/groups`
show `rollout` and `pilot_until`.

**Controller note.** During a pilot with no signed data agreement, there is
no agreement that makes the school the controller and mr-salih.org its
processor. Until the school signs, mr-salih.org (Leroy) is likely to be
treated as the **controller** of the pilot's personal data under the Saudi
PDPL, with the controller's duties (lawful basis, privacy notice, guardian
consent for children, records of processing, breach notice). Getting the
school to sign the agreement (even an interim one) during the pilot moves
that role to the school. This is a note, not legal advice.

## Verification step

A school must be verified before it can have staff invitations, classes or
pupils (PR 24). Leroy verifies by hand, and UMS now checks the evidence is
there:

1. `create_school` (or `update_school`): the school's **website** and its own
   **email domain**.
2. `send_school_email_check`: UMS emails a link to an address **on that
   domain** (subdomains allowed). The page has a Confirm button (a mail
   scanner opening the link confirms nothing). The link works once, for 7
   days. Without UMS email settings the tool returns the link to send by hand.
3. `set_school_verification` with `verified` refuses until the website, the
   domain and a confirmed address on it are all there
   (`409 verification_incomplete`). Changing the domain clears the confirmation.

## Approved apps

- `app.approved`, `app.purpose`, `app.data_used`: Leroy's approved list
  (`set_app_approval`; an approved app needs a purpose and data used). Apps
  with `data_mode = no_personal_data` are never on it. Migration 011 approves
  every existing school-agreement app and writes the purpose and data used
  for DINO and the Materials Shop; others show "[not written yet]" until set.
- `school_app`: which approved apps each school has **switched on**. Migration
  011 switches on, at every school, the approved apps its people already use,
  so BISAK keeps DINO and anything its staff already signed in to.
- `POST /v1/context` refuses an app the person's school has not switched on
  (`403 app_not_enabled`). `GET /v1/me/apps` lists only switched-on apps, and
  `GET /v1/me/groups` lists each school's `apps`.
- The school admin switches apps on and off on `/school/<id>` or with
  `PUT /v1/schools/{id}/apps/{app}`, and downloads the list (app, purpose,
  data used, on or off) as CSV from the page or `GET /v1/schools/{id}/apps.csv`.
  Teachers see only the switched-on apps (`GET /v1/schools/{id}/apps`).

## App API (context token)

| Method | Path | Who |
|---|---|---|
| GET | `/v1/schools/{id}/agreement` | school staff: state, current, history, text URL |
| POST | `/v1/schools/{id}/agreement` | school admin: `{ name, role, version }` |
| POST | `/v1/schools/{id}/agreement/end` | school admin: `{ reason }` |
| GET | `/v1/schools/{id}/apps` | staff (teachers: switched-on only) |
| PUT | `/v1/schools/{id}/apps/{app}` | school admin: `{ enabled }` |
| GET | `/v1/schools/{id}/apps.csv` | school admin |

"School admin" here also means the group's owner or admin.

## UMS's own pages

`/account` and `/school/<id>` need sign-in. "Sign in" goes through Keycloak
with the sign-up client (`signup_session.kind = 'web'`, same
`/signup/callback`, so no Keycloak change), then UMS sets an `ums_web`
cookie (HttpOnly, SameSite=Lax; the database keeps only its hash). The session
ends after 2 hours without use, and 8 hours after sign-in at most
(`UMS_WEB_SESSION_HOURS`). Forms carry a per-session csrf value.
Ending the agreement on the page asks for the school's name.

**Sign out** (`/account/sign-out`) ends the UMS session **and the Keycloak
sign-in session** it came from (the id token's `sid`, kept in
`web_session.kc_sid`; ended with the admin API as UMS's service account), so
signing in again needs the password, also on a shared school computer. It
also signs the person out of the apps sharing that sign-in in the same
browser. If Keycloak can't be reached the page says so and asks them to
close the browser.

## Admin tools (Claude connector)

`update_school`, `send_school_email_check`, `set_school_verification` (now
checks the evidence), `list_school_agreements`, `record_school_agreement`,
`end_school_agreement`, `list_apps`, `set_app_approval`, `list_school_apps`,
`set_school_app`. `get_group` shows the data agreement state.

## Exports

UMS exports what it holds: rosters, memberships, agreements and activity
summaries. Work kept in an app is asked for when a school's or teacher's export
link is used, if a site admin has set the app's export address (design 20); work in other apps is
exported from that app. Each export says which. Every export is audited.

| Who | How |
|---|---|
| School admin: everything in the school group | "Email me an export link" on `/school/<id>` (Export), or `POST /v1/schools/{id}/exports`: an emailed single-use link that needs an authenticator app code (GDPR day 4, [20-exports-and-alerts.md](20-exports-and-alerts.md)). Also while read-only. |
| Teacher: only their own classes | "Email me a link" on `/account`, or `POST /v1/me/exports { school_id?, class_ids? }`. UMS emails a **link, never a file**, to the account's address, which must be on the school's email domain (so only while they still control their school email). The link is **single-use**, works **24 hours**, and needs **sign-in as the same account**; it opens a page with a Download button. Classes they stopped teaching are left out. Table `data_export` (token hash only). Without UMS email settings it refuses (`503 email_not_configured`): the link never comes back to the app. |
| Anyone (pupils too): their own data | "Download my data" on `/account` (`/account/my-data.json`), or `GET /v1/me/export` (Keycloak token). Works after the school's agreement ended, until the data is deleted. |

## Pupil password resets

`POST /v1/persons/{id}/password` (teacher of one of the pupil's classes, or a
school admin): UMS sets a **temporary** password in Keycloak and shows it once;
Keycloak makes the pupil choose their own at the next sign-in, so the teacher
never knows the password the pupil goes on to use. PIN resets
(`POST /v1/persons/{id}/pin`) work as before.

Both are logged (`pupil.reset_password`, `pupil.reset_pin`) and leave an
`account_notice`. The pupil is told at the next sign-in: `POST /v1/context`
returns `notices` ("Your teacher (Tom Q.) reset your password on 2026-12-05.
If you didn't ask for this, tell your teacher."), the app shows them and
calls `POST /v1/me/notices/seen`; `GET /v1/me/notices` lists unseen ones, and
UMS's `/account` page shows them once. Apps (DINO, Kerf, db-sim) still have
to show them; DINO is not changed yet.

## School ID instead of an email

Pupils joining a verified school's class can choose "My school ID" on the join
page instead of a username or email. Their login is `<school code>.<id>` (the
same form as PIN pupils), the id is stored as the pupil's `pupil_code` and is
unique in the school, and no email is kept. Teachers can still make pupils
with a school ID and a PIN card (`POST /v1/classes/{id}/pupils` with
`pupil_id`).

## Still to do

- **Write the real school data agreement** and give it a new version.
- Apps showing `notices` at sign-in and respecting `data: read_only` (DINO: not until Leroy says).
- Apps exporting their own work for a teacher's link (UMS only exports what it holds).

## Classes each licence covers (Dec 5 2026)

Update (Leroy, Dec 5 2026, "each app can have different classes"): the list
is shown for **every** switched-on app, not only capped ones. An app with no
cap can cover any number of classes; until the school chooses, it covers every
class. Each app has its own choice. Apps honour it by reading `licensed`.

Some plans cap the classes an app serves across a whole school (features
`max_classes` + `max_classes_scope: "school"`; the Materials Shop School
Licence, and the base School plan since migration 017, cover 20). Leroy
decided the school chooses those classes in UMS, not in each app:

- The school admin page `/school/<id>` has a "Classes <app> covers" list for
  each switched-on app: tick (up to the limit, where there is one), save, or clear
  the choice. The site admin page `/admin/schools/<id>` has the same list, and
  the connector has `list_licensed_classes` / `set_licensed_classes`.
- Stored in `school_app_class_choice` (the school has chosen) and
  `class_app_licence` (the classes). Every change is audited
  (`school_app.licensed_classes`).
- Apps read it with a context token: `GET /v1/me/classes` gives each class
  `licensed` (true/false for the calling app, or null when the school hasn't
  chosen), and `GET /v1/me/licensed-classes[?app=]` gives, per school of the
  person, `{school_id, limit, chosen, class_ids}`. Until a school chooses, the
  app uses its own default.

## More apps (Dec 5 2026)

Database Practice (`db-sim`) and Kerf (`kerf-sabre`) are approved apps
(migration 019), off at every school until its admin switches them on. UMS
maps a Keycloak client to an app through `app.keycloak_client_id`; `UMS_APPS`
only maps clients the table doesn't name (Dec 9 2026: the table wins, so a stale
`.env` entry can't send a client to the wrong app), so the site admin adds future apps at `/admin/apps`
("Add an app") or with the connector's `add_app`, with no code change.
