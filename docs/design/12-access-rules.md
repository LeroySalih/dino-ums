# 12. Pupil data access rules

Spec (Leroy, 17 Dec 2026): https://claude.ai/artifact/PuVZhYD8MPyV2cVGMsH5G9. Code:
`testbed/ums/src/access.js`, migration `024_access_rules.sql`, tests
`testbed/ums/test/access-rules.test.js`.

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
  for with a tick per field group and action to approve (never more than asked), and the rules
  (read only).
- On the preview, DINO-lite (app `dino`) runs at `/dino` and asks for the sensitive group, so a
  school admin can approve it and see On Learning Support Plan in its class rosters.
- Site admin API and Claude connector tools: `get_access_rules`, `set_access_mode`,
  `set_access_rules`, `set_field_group`, `remove_field_group`, `set_app_scopes`,
  `approve_app_scopes`. Every change is in the audit log.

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
| Teacher | own classes | basic, sign_in, academic | read |
| School admin | school | basic, academic, sensitive | all |

Teachers read usernames so they can help pupils sign in (Leroy, 17 Dec 2026). No default rule
reaches identity; a school can add one. Switching a school on therefore takes family names, emails
and pupil IDs out of apps' rosters, so shadow mode logs that for every pupil. Apps already using UMS
were set to ask for, and approved for, reading basic and sign_in where the school had them on.

## Not built yet

- No Cerbos (Leroy, 17 Dec 2026): the checks stay inside UMS (`src/access.js`).
- Other writes (`POST /v1/classes/{id}/pupils`, PIN and password resets) still use the old checks.
- Whether pupils and guardians see On Learning Support Plan in their own data export (next topic).
- Screens to edit rules and field groups (site admin API and connector only for now).
- Year leader reach, learning assistants, pupils and guardians.
- Sensitive fields: the first is **On Learning Support Plan** (`learning_support_plan`, yes/no;
  Leroy, 17 Dec 2026), kept in `pupil_detail`, in every school's sensitive group. Shown in rosters
  only when a school is on; set with `PUT /v1/persons/{id}/fields/{field}` through the rules
  (create/update/delete); in the school export; the audit names the field, never the value. Column
  encryption (`src/fieldcrypt.js`: AES-256-GCM, keys in `UMS_FIELD_KEYS` outside the
  database, key id per value for rotation, pupil and field bound in). Only fields marked
  `encrypted` may go in a school's sensitive group. No disk encryption (Leroy, 17 Dec 2026: not possible on the VPS).

## Review later

Decisions Leroy made for now and asked to come back to:

- **Where the field keys live** (Leroy, 19 Dec 2026): for now `UMS_FIELD_KEYS` stays in the
  server's `deploy/.env`. Review this later, for example a secrets file readable only by the UMS
  container, and a copy backed up apart from the data backups.
- **Which fields are sensitive** (Leroy, 19 Dec 2026): for now only On Learning Support Plan. Review
  this later as UMS holds more about pupils.
