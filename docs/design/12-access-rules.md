# 12. Pupil data access rules

Spec (Leroy, 17 Dec 2026): https://claude.ai/artifact/PuVZhYD8MPyV2cVGMsH5G9. Code:
`testbed/ums/src/access.js`, `pupilfields.js`, `yearleaders.js`, `accesspages.js`, migrations
`024_access_rules.sql` and `040_access_rules_stage_2.sql`, tests `testbed/ums/test/access-rules.test.js`
and `access-stage-2.test.js`.

## What is built (stage 1)

- **Pupil fields** (`pupil_field`): the fields UMS holds about a pupil. Today: first name,
  family name, email, username, pupil ID.
- **Field groups** per school (`field_group`, `field_group_field`). Every school starts with
  basic, academic and sensitive. A school can add its own; the three standard ones can be emptied
  but not removed. A field in no group can't be reached by any rule.
- **Rules** per school (`access_rule`): role + reach + field group + actions (create, read,
  update, delete). Reach is `own_classes` (pupils in classes the person is in) or `school`.
  Deny by default; several rules for one person add together; a role the school has archived
  stops counting.
- **App scopes**: what an app asks for (`app_scope`) and what each school approved
  (`school_app_scope`, never more than asked). An app gets the overlap of the person's rules
  and its approval. Asking for more changes nothing until the school approves it.
- **Restricted**: a field the person may not read comes back as `"restricted"`, the same
  whether the value is empty or not, and is listed in the row's `restricted` array. Pupils out
  of reach are left out.
- **Switch per school** (`school.access_rules`): `off` (the older roster behaviour), `shadow` (works out the new answer, logs `[access shadow]` lines with ids and field names
  only, still answers as today), `on`. When on and the check fails, UMS answers
  `503 access_check_failed` (fail closed).
  **New schools start `on`** (GDPR design rule 3, Leroy, Dec 20 2026; migration 026), so deny by
  default applies from the first pupil. Schools made before then keep their setting until a
  school admin or site admin switches them on (off, then shadow, then on) before real pupil data
  goes in.
- Applied to `GET /v1/classes/{id}/members`. `GET /v1/me/access` shows an app what applies.
- School admin page (`/school/<id>`, "Pupil data"): the off/shadow/on switch, what each app asked
  for with a tick per field group and action to approve (never more than asked).
- On the preview, DINO-lite (app `dino`) runs at `/dino` and asks for the sensitive group, so a
  school admin can approve it and see On Learning Support Plan in its class rosters.
- Site admin API and Claude connector tools: `get_access_rules`, `set_access_mode`,
  `set_access_rules`, `set_field_group`, `remove_field_group`, `set_app_scopes`,
  `approve_app_scopes`. Every change is in the audit log.

## Stage 2: writes, school screens, additional fields, year leaders (22 Dec 2026)

Leroy's decisions (22 Dec 2026), which this builds:

| Question | Decision |
|---|---|
| Who creates additional fields? | Only school admins (GDPR data minimisation). |
| What may teachers change? | Not names or usernames, which they only see. They fill in additional fields for pupils in their own classes, where the admin lets them. |
| Who reads and writes an additional field? | The school admin says so when adding it, in a matrix: fields down the side, roles across the top, each cell no access, see, or see and change. |
| Year leaders | Not view-only. They ask the admin for a field (house points, behaviour points, detentions) and can be given see and change. |
| Pupils and parents | Two separate roles in the same matrix, both off to start. A pupil reaches only their own record and a parent only their linked children. They can only see. |
| Sensitive fields | The admin chooses "secure field" when adding it, not a sensitive group. |
| Row level security | For schools, teachers and parents: a parent can only ever reach their own children's data, even when permissions are set wrongly. |
| Adding pupils, resetting passwords and PINs | Teachers keep both for their own classes. A school admin can switch either off. |
| Encryption keys | Stay in `deploy/.env`, with a copy in Leroy's Apple Passwords. |

### Additional fields

- A school admin adds them on `/school/<id>` (Additional fields): name, why the school needs it
  (required), kind (text, number, yes or no), a subject if it is for one subject, secure or not, and the
  matrix. At most 40. Kind and secure can't be changed afterwards. Removing a field asks first, and
  deletes every value.
- **Every value is encrypted**, secure or not (`src/fieldcrypt.js`). A server without
  `UMS_FIELD_KEYS` refuses to save one (`503 field_key_missing`).
- A **secure** field reaches only apps the school approved for the sensitive group. The others need
  approval for the group `additional`, which stands for all of a school's non-secure additional fields and
  holds no fields or rules of its own.
- With a subject, a teacher reaches the field only for pupils in their classes for that subject.
- Which pupils a role reaches: teacher, own classes; year leader, their years; pupil, themselves;
  parent, linked children (none while the school's parent access is off); other staff, the whole school.

### Row level security

There was none before this change: the limits between schools were only in each query. Now
`asViewer()` (`src/db.js`) runs an app's request with `ums.viewer` set to the person asking, and PostgreSQL
itself shows only: that person, their linked children (while parent access is allowed), and people at
a school where they are active staff. It covers `person` and `pupil_detail`, for rosters, children and
pupil fields, and is forced, so it holds for the live `ums` user, who owns the tables. No setting widens it.

Migration 066 adds parents' email addresses (`parent_contact`, `parent_contact_mail`, `parent_email_stop`): the pupil's teachers and school admins only.

Migration 063 (Version 1.1) adds `guardianship` (parent links) and `parent_link_code` (single-use codes).
Running as a person, only the parent and the pupil in a link can read it and nobody can change one; only
the school's staff can read, make or cancel its codes. The children in a parent's token (`src/caps.js`),
`GET /v1/me/children`, `GET /v1/me/school-settings`, and making and cancelling a code run this way. Using a code does not:
the parent isn't linked yet. Nor do the school's own list of parents and removing a link.
It can't tell whether the school gave a code to the right parent.

Memberships, classes, activity and the rest of UMS's own web pages are not covered yet (dashboard item 6.6).

### Writes

- `PUT /v1/persons/{id}/fields/{field}` takes names, On Learning Support Plan and additional fields.
- `POST /v1/classes/{id}/pupils` needs a rule with `create` on the first name (and the family name, if sent);
  password and PIN resets need `update` on the username. Off and shadow answer as before.
- DINO, The Materials Shop and Kerf do these today, so migration 040 widened what they ask for, and what
  schools had approved for them, by exactly that.

### Year leaders

A standard role, `year_leader`, with the years they lead (`staff_year`), set by the school admin on the
Year leaders screen. Years go when the role ends. A pupil's year is the one on their membership, or else
their classes'. In the token: `{ "r": "year_leader", "school", "years" }`. Only where a school's rules are on.

### Checked against the company design rules

The company-wide design requirements (Google Drive, business-docs/GDPR) win over this note.

| Rule | How it is met |
|---|---|
| 1 Simplified language | The new pupil notice text and what a pupil is told about parents are short, in a KS2 and a KS3 to KS5 version. |
| 2 Minimum data | No field exists until a school admin adds it and says why. The page says not to keep health, religion, ethnic background, learning support or safeguarding notes. |
| 3 School's permission | An app gets a field only if the matrix allows the person **and** the school approved the app. |
| 5 and 8 Rankings | UMS returns each pupil's own value and no ranking. Apps must not rank points or detentions unless the school switched rankings or leaderboards on (`GET /v1/me/school-settings`). |
| 11 Parent access | On by default as before, and `GET /v1/me/children` is unchanged. Only additional fields start closed to parents. |
| 12 Encryption | All additional values: AES-256-GCM, keys outside the database. |
| 13 Retention | Values go with the pupil and with the field. The audit log has the field and the action, never the value. |
| 15 Mass changes | One person changing details of 25 pupils in an hour is a warning, 200 an alert; clearing them for more than 30 in 10 minutes is an alert; removing a field counts the values removed. |
| 20 Tell people plainly | The pupil notice names details a school adds. When a field is opened to parents, pupils with a linked parent see the notice again, saying so. |
| 21 Rights requests | The school export has every value, whoever may see it. A pupil's own download has the fields open to pupils and says to ask the school for the rest, because school pupils' requests go through the school. Deleting a pupil deletes the values. |
| 24 Minimal admin access | Site admin and the Claude connector don't show additional fields or values. |

## Defaults

Leroy (17 Dec 2026): by default everybody sees only a class, a first name and an initial.

| Field group | Fields |
|---|---|
| basic | first name, family name initial (worked out from the family name) |
| sign_in ("Sign-in") | username |
| identity ("Full name and contact") | family name, email, pupil ID |
| academic | none yet |
| sensitive | On Learning Support Plan (encrypted) |

| Role | Reach | Field groups | Actions |
|---|---|---|---|
| Teacher | own classes | basic | create (add pupils), read |
| Teacher | own classes | sign_in | read, update (reset passwords and PINs) |
| Teacher | own classes | academic | read |
| Year leader | their years | basic, sign_in, academic | read |
| School admin | school | basic, academic, sensitive | all |
| School admin | school | sign_in | update (reset passwords and PINs) |

Teachers read usernames so they can help pupils sign in (Leroy, 17 Dec 2026). No default rule
reaches identity; a school can add one. Switching a school on therefore takes family names, emails
and pupil IDs out of apps' rosters, so shadow mode logs that for every pupil. Apps already using UMS
were set to ask for, and approved for, reading basic and sign_in where the school had them on.

## Not built yet

- No Cerbos (Leroy, 17 Dec 2026): the checks stay inside UMS (`src/access.js`).
- Row level security for memberships, classes, activity and UMS's own web pages (dashboard item 6.6).
- Switching BISAK on (dashboard item 6.4): not before 2 January 2027.
- Learning assistants.

## Sensitive fields

- The first is **On Learning Support Plan** (`learning_support_plan`, yes/no;
  Leroy, 17 Dec 2026), kept in `pupil_detail`, in every school's sensitive group. Shown in rosters
  only when a school is on; set with `PUT /v1/persons/{id}/fields/{field}` through the rules
  (create/update/delete); in the school export; the audit names the field, never the value. Column
  encryption (`src/fieldcrypt.js`: AES-256-GCM, keys in `UMS_FIELD_KEYS` outside the
  database, key id per value for rotation, pupil and field bound in). Only fields marked
  `encrypted` may go in a school's sensitive group. No disk encryption (Leroy, 17 Dec 2026: not possible on the VPS).

## Review later

Decisions Leroy made for now and asked to come back to:

- **Where the field keys live** (Leroy, 19 and 22 Dec 2026): for now `UMS_FIELD_KEYS` stays in the
  server's `deploy/.env`, with a copy in Leroy's Apple Passwords. Without the key, encrypted values can't be
  read, from a backup either. Review this later, for example a secrets file readable only by the UMS
  container, and a copy backed up apart from the data backups.
- **Which fields are sensitive** (Leroy, 19 Dec 2026): for now only On Learning Support Plan
  among the standard fields; schools choose secure for their own (22 Dec 2026). Review
  this later as UMS holds more about pupils.
