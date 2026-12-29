# 14. Retention, the apps' archived and removed feed, and rights requests

GDPR design rules 13, 21 and 25 (Leroy, Dec 20 2026; "Day 5" on the task
dashboard). Built in `testbed/ums`: migration `036_retention_and_changes.sql`,
`src/retentionjobs.js`, `src/changes.js`, `src/rights.js`.

## Retention periods

| What | Kept for | Job | How |
|---|---|---|---|
| A school's data after its agreement ends | 12 months read-only, then deleted | `school_data` | `src/retention.js` (unchanged, runs by itself unless `UMS_RETENTION_AUTO_DELETE=false`) |
| Activity events | 2 years | `activity` | deleted by date |
| Audit log (ids and counts only) and sweep records | 6 years | `audit` | deleted by date; the database refuses any other change or an earlier delete (migration 057) |
| The apps' archived and removed feed | 400 days | `change_feed` | deleted by date |
| A class place someone left | 90 days | `class_places` | the `class_member` row goes |
| Pupils and staff who left every school | 90 days after leaving | `leavers` | the whole person goes, as `remove_person` (login too, if it has no other person). Blocked ones (e.g. only owner of a group) are listed, never forced |
| Logins with no sign-in | 2 years, then flagged; deleted 90 days later | `inactive_flag`, `inactive_delete` | the school admin gets one email per school, and for a home account the parent who set it up (a count, the date and a link; no names). Signing in removes the flag. Site admins are never flagged |
| Billing (Paddle events, ended subscriptions, trial claims) | 6 years | `billing` | deleted by date |
| School agreements and accepted terms | 6 years after they end | `agreements` | shown here; kept and deleted by `src/records.js` (GDPR day 6, migration 032) |
| Home data after a subscription lapses | 90 days, after a reminder | `home_data` | shown here; run by `src/homeaccounts.js` (GDPR day 7, `UMS_HOME_LAPSE_JOBS`) |
| A home account its owner closed, or suspended because the pupil is under 13 | 90 days | `home_closed` | shown here; run by `src/closeaccount.js`, always on. A closed parent's account waits for their children's accounts and isn't counted until then |
| A child's home account after the parent ended permission | 90 days | `home_ended` | shown here; run by `src/homeaccounts.js`, always on. A paused one waits and isn't counted |
| A class without a school nobody uses | 90 days after it was last used | `no_school_classes` | shown here; run by `src/noschool.js`, always on (22-teacher-without-a-school.md) |

The jobs run with the retention sweep (every `UMS_RETENTION_SWEEP_HOURS`,
6). **`UMS_RETENTION_JOBS=preview` is the default**: the jobs only count what
is due and write a `retention_run` row; nothing is deleted, flagged or
emailed. `UMS_RETENTION_JOBS=delete` turns them on. Site admin > Retention
(`/admin/retention`, connector tool `retention_status`) shows what is due now
and the last runs. Each period has its own setting (`UMS_KEEP_*`,
`UMS_INACTIVE_*` in `src/config.js`).

Pupil work held by apps follows the same rule through the feed: an app
archives a person when the feed says `archived` and deletes them when it says
`removed` (90 days after they left, or at once for a rights request).

## The apps' feed

`account_change` gets a row whenever a person stops or starts being able to use
an app, or is deleted. Triggers write it, so every path is covered (site
admin, school admin, connector, archive, retention, clean-up):

| change | reason | when |
|---|---|---|
| `archived` | `left_school`, `suspended`, `school_archived` | an active membership ends, is suspended, or its school is archived |
| `archived` | `login_suspended`, `login_deleted` | the login is switched off (every person of that login). Also a teacher without a school who closed their account, and their pupils, until it is deleted 90 days later |
| `restored` | `reinstated`, `school_unarchived`, `login_active` | back again |
| `removed` | `removed_by_admin`, `rights_request`, `left_school_90_days`, `inactive_2_years`, `school_data_deleted` | the person is deleted from UMS |
| `removed` | `class_unused_90_days`, `class_deleted`, `class_pupil_removed`, `class_teacher_removed` | a class without a school, one pupil in it or its teacher is deleted. The first two also carry `class_id` |
| `class_removed` | `class_unused_90_days`, `class_deleted` | the class `class_id` itself is deleted, one row after its pupils' rows, also when it had none. `person_id` is its teacher, who stays |
| `group_removed` | `school_data_deleted`, `removed` | the whole school (`group_id`) is deleted, one row after its people's rows. `person_id` is all zeros: nobody (Dec 29 2026) |

Each row keeps ids only (person, group, school, role) and the apps that may
hold a copy: those switched on at a school in the person's group, plus those
the login has used. Apps read it with `GET /v1/apps/changes` and an app
(client-credentials) token: see `docs/integration/04-api.md`.

## Rights requests (one person)

School pupils ask their school; anyone else writes to `privacy@mr-salih.org`
(`UMS_PRIVACY_EMAIL`). The public page `/concern` ("Report a concern", linked
from every UMS page's footer; every app links to it) says so in plain words.

The site admin answers from the person's page (`/admin/people/<id>`, section
"Rights request"), or with the connector:

- **Find**: Find people by first name, email or username, or id.
- **See**: what UMS holds, as counts, and which apps may hold a copy (`person_rights`).
- **Export**: email the person's own address a link to sign in and download
  their data (`send_data_link`). The email holds no data. Logins with no email
  (pupil usernames and cards): their school admin exports.
- **Correct**: names on the same page; roles on their page at each school.
- **Delete everywhere**: preview, tick that the person or their school asked,
  then delete (`remove_person` with `reason: rights_request`). The feed tells
  every app that may hold a copy to delete it.

Admin views still show only id, first name and family initial (rule 24).

## Still open

- Apps must read the feed (prompts for each app's own agent; the app repos are read-only here).
- `UMS_RETENTION_JOBS=delete` on live, after Leroy has checked the Retention page.
