# Migrating DINO (planner-004) onto UMS

Based on planner-004's `src/migrations/` (schema dump plus migrations up to
154), `src/lib/auth.ts`, `src/lib/roles.ts`, `src/lib/oauth/` and
`docs/KERF-SSO.md`.

## What DINO has today

| Concern | DINO today |
|---|---|
| People | `profiles`: `user_id` (lowercase UUID as text), names, `email` (unique), bcrypt `password_hash`, `is_teacher` (legacy), `active` (139), `must_change_password` (118), `father_email`, `mother_email` (067), UI prefs (`lesson_view_mode`, `show_experimental_activities`) |
| Roles | `roles` (`teacher`, `pupil`, `technician`, `admin`) + `user_roles`; `effectiveRoles()` adds `teacher` for `is_teacher` and `pupil` when no rows. Global, not per school. |
| Classes | `groups`: `group_id` text like `25-7A-DT` (year-yeargroup-subject), `subject`, `year_group`, `join_code`, `active`. No display name, no school. |
| Class membership | `group_membership (group_id, user_id)`: no role, so staff and pupils are mixed (`isPupilRoleSet` separates them) |
| Who teaches a class | `timetable_slot_groups (teacher_id, day, period, group_id)` |
| Schools, tenants, billing | none: one install serves one school |
| Sessions | `auth_sessions` (cookie, 1 h rolling), `sign_in_attempts`, `password_reset_tokens` (153) |
| Sign-in for other apps | DINO is an OAuth server: MCP clients and Kerf (`kerf-editor`, `kerf-admin`) with RS256 JWTs, `sub = user_id`, `roles`, optional `groups` |
| Activity | `pupil_sign_in_history`, `activity_submission_events`, submissions and marks |
| Leavers | `scripts/purge-leavers.sh`: sets `active = false`, keeps marks |
| Keys onto people | about 31 `user_id`, 22 `pupil_id`, 2 `teacher_id` columns across DINO's tables; 16 `group_id` columns |

## Principle: keep DINO's ids

DINO has ~55 columns keyed on `user_id` and 16 on `group_id`. Re-keying them
all is the riskiest part of any migration, so:

- **`person.id` = DINO's `profiles.user_id`.** It is already a UUID. Every
  existing row in DINO stays valid, and Kerf's people (whose id is DINO's
  `sub`) stay valid too.
- **`class.code` = DINO's `groups.group_id`** (`25-7A-DT`), with a new UUID
  `class.id`. DINO adds a `ums_class_id` column to its `groups` table and
  keeps using its text id internally.

DINO keeps `profiles` and `groups` as **local projections** of UMS, filled
by webhooks, so its joins and foreign keys keep working. It stops writing
names, emails, passwords, roles and memberships itself.

## Mapping

| DINO | UMS |
|---|---|
| The install | one `group` (kind `school`) + one `school`, verified. The school DINO serves today. |
| `profiles` row | `account` (new id, `email`, Keycloak user) + `person` (id = `user_id`, names) |
| `profiles.email` null (if any) | account with a generated username `<school>.<pupil_id>` and a PIN reset |
| `password_hash` (bcrypt) | imported into Keycloak via a bcrypt hash provider; Keycloak re-hashes to its own algorithm on next sign-in |
| `must_change_password = true` | Keycloak required action `UPDATE_PASSWORD` |
| `active = false` | person `left`; membership `left`; see "Leavers" below |
| role `teacher` / `is_teacher` | membership `teacher` |
| role `admin` | membership `school_admin` + `group_role` admin; Leroy's account `is_platform_admin` |
| role `technician` | membership `technician` |
| role `pupil` (and no staff role) | membership `pupil` |
| staff who also hold `pupil` | the `pupil` role is dropped; DINO keeps "preview as pupil" as its own feature |
| `groups` row | `class` (`code` = `group_id`, `name` = `group_id` until someone names it, `subject`, `year_group`, `academic_year` from the `25-` prefix, `join_code`, `status` from `active`) |
| `group_membership` + pupil role | `class_member` role `pupil` |
| `group_membership` + staff role, or `timetable_slot_groups.teacher_id` | `class_member` role `teacher` |
| `father_email`, `mother_email` | `invitation` rows (role `guardian`, relationship `father`/`mother`), **not sent** until Leroy says so |
| `pupil_sign_in_history` | `activity_event` type `login`, `app_code = 'dino'` |
| `activity_submission_events`, marks | stay in DINO. From cut-over DINO also posts summary events (`activity_completed`, `score_recorded`). Optional backfill of the current year. |
| `auth_sessions`, `sign_in_attempts`, `password_reset_tokens` | retired (Keycloak) |
| `oauth_*` for Kerf | Kerf becomes a Keycloak client + UMS app; DINO's first-party OAuth for Kerf is retired |
| `oauth_*` for MCP | stays in DINO for now (teacher-only MCP access to DINO's own content); later it can trust Keycloak tokens |
| `lesson_view_mode`, `show_experimental_activities` | stay in DINO (app preferences) |
| `subjects`, `teacher_subjects`, `school_years`, `year_group_levels`, curricula | stay in DINO |
| (none) | `plan` `free` + a paid plan; the school gets the paid plan, matching what DINO does today |

## Leavers

DINO keeps leavers' marks forever today. The agreed policy is 90 days after
leaving, then deletion. Applying that at cut-over would start deleting past
pupils' work 90 days later. Open question 5 asks how to treat existing
inactive accounts (proposal: they enter UMS as `left` with `delete_after`
set 90 days after cut-over, and Leroy is shown the count first).

## Phases

Each phase can be rolled back on its own.

1. **Stand up UMS** (KSA host, PostgreSQL, Keycloak with the bcrypt and PIN
   extensions). Import script reads DINO's database read-only and fills UMS.
   Re-runnable; matches on `user_id` and `group_id`, so it can run nightly
   while nothing else changes.
2. **Shadow.** DINO still signs people in itself. A comparison job checks
   rosters in UMS against DINO each night. Fix the import until they match.
3. **Sign-in moves to Keycloak.** DINO becomes an OIDC client of Keycloak and
   asks UMS for a context token. `sub` = the same `user_id`, so nothing else in
   DINO changes. DINO's sign-in pages are replaced by Keycloak's. Rollback:
   switch back to `auth_sessions`, which is left in place.
4. **Rosters move to UMS.** Class, membership and pupil-creation screens in
   DINO link to the UMS admin UI (or call the UMS API). DINO's `groups`,
   `group_membership`, `user_roles` and the identity columns of `profiles`
   become projections written only by the webhook handler. Kerf moves to
   Keycloak + UMS at the same time or later.
5. **Clean up.** Drop DINO's password, session and role tables and the Kerf
   OAuth clients. Replace `purge-leavers.sh` with UMS's leave + delete flow
   and DINO's `person.deleted` handler.

## Changes DINO needs

- OIDC client (Keycloak) + context token verification (replace
  `src/lib/auth.ts` internals; keep `requireRole`-style helpers but read
  `caps`).
- Webhook endpoint writing the projections, handling `person.deleted`
  (delete submissions, files, feedback) and `export.requested`.
- `ums_class_id` on `groups`; class/teacher/pupil lookups from projections.
- Post summary events to `/v1/activity-events` alongside
  `logActivitySubmissionEvent`.
- Entitlement checks for paid features (start with none; everything on for
  the existing school).
- One school today: all DINO data belongs to one group. When a second school
  uses DINO, DINO's own content tables (units, lessons, curricula) need a
  `group_id` too. That is DINO's own change, out of scope for UMS, but worth
  planning (open question 6).
