# API outline

REST + JSON under `/v1`. An OpenAPI file follows once this outline is agreed.

- **User calls** carry a context token (`Authorization: Bearer`), except the
  few under `/v1/me` and `/v1/context` that take the Keycloak token.
- **App calls** (server-to-server) carry the app's client-credentials token.
- **Admin calls** under `/v1/platform` need `is_platform_admin`.
- Errors: `{ "error": "code", "message": "…", "details": {…} }`. `message` is
  English; `error` is a stable code the UI translates.
- Lists page with `?cursor=…&limit=…`.
- Every write accepts `Idempotency-Key`.
- `Accept-Language` picks the language of emails UMS sends on the caller's
  behalf.

## Session and context

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/v1/me` | Keycloak | Account (locale, email, status), plus `legal`: accepted and current versions of the Terms and Privacy Statement, `needs_acceptance` for staff, parents and self-signed-up pupils, `accept_url` ([09-legal.md](09-legal.md)) |
| POST | `/v1/me/legal/accept` | Keycloak | Record that the signed-in person accepted the current versions (body: `terms`, `privacy` versions shown) |
| GET | `/v1/legal` | none | Current titles, versions and URLs of the Terms and Privacy Statement |
| PATCH | `/v1/me` | Keycloak | Locale, display name |
| GET | `/v1/me/groups` | Keycloak | Groups with an active person, with school names and the person's capacities |
| POST | `/v1/context` | Keycloak | `{ group_id, app }` → `{ context_token, expires_in }` |
| GET | `/.well-known/jwks.json` | none | Keys for context tokens |
| GET | `/v1/context/picker?app=dino&return_to=…` | Keycloak (browser) | Hosted group picker page |

## Signup

Built differently from this sketch: see [08-sign-up.md](08-sign-up.md)
(UMS pages at `/signup`, then Keycloak's form). The table below is the
original outline.

| Method | Path | Purpose |
|---|---|---|
| ~~POST~~ | ~~`/v1/signup/teacher`~~ | Retired Dec 5, 2026: no solo teacher groups. Staff join from a verified school's invitation (08-sign-up.md). |
| GET | `/v1/installation` | No sign-in. This installation's switches: `{ installation, self_signup: { enabled, min_age }, parent_home_accounts, school_pick_list, flows, teacher_no_school }` (13-installations.md). With `?app=<app code>`: that app's own final answers, and `app`; `404 unknown_app`. |
| POST | `/v1/signup/pupil` | Not built. Only where the installation has self sign-up on; checks age against `min_age` without storing a birth date (GDPR rule 2). |
| POST | `/v1/consents` | `{ guardian_email }` → emails the parent a consent link |
| GET / POST | `/v1/consents/{token}` | The parent's page: view what is asked, `grant` or `refuse` |

## Schools

| Method | Path | Purpose |
|---|---|---|
| GET | `/v1/schools/search?q=&domain=&country=` | Find a school to join; also the duplicate check (returns name, city, verified flag only) |
| POST | `/v1/school-applications` | `{ name, website, contact_email, country, city, note }` → sends a code to `contact_email`; response includes duplicate candidates |
| POST | `/v1/school-applications/{id}/verify-email` | `{ code }` |
| GET | `/v1/school-applications/{id}` | Status for the applicant |
| GET | `/v1/schools/{id}` | Details (members of the school) |
| PATCH | `/v1/schools/{id}` | Name, translations, week days, join policy (school_admin) |
| GET/PUT | `/v1/schools/{id}/sign-in-methods` | Which methods are on (school_admin) |

## Memberships, joining and invitations

| Method | Path | Purpose |
|---|---|---|
| POST | `/v1/schools/{id}/join-requests` | A teacher asks to join. Makes a person in the school's group (if none) and a `pending` membership. |
| GET | `/v1/schools/{id}/memberships?status=&role=` | Roster of staff and pupils |
| POST | `/v1/memberships/{id}/approve` · `/reject` · `/suspend` · `/end` | Decide or end a membership |
| POST | `/v1/schools/{id}/invitations` | `{ email, role, class_ids? }` (school_admin; `class_ids` for a teacher only) |
| POST | `/v1/groups/{id}/invitations` | Group admin invitations |
| GET | `/v1/invitations/{token}` | What the invitation is for (no login needed) |
| POST | `/v1/invitations/{token}/accept` | Keycloak token; makes or reuses the person and activates the membership |
| DELETE | `/v1/invitations/{id}` | Revoke |

## Classes and pupils

| Method | Path | Purpose |
|---|---|---|
| GET | `/v1/schools/{id}/classes?year=&mine=true` | Classes |
| POST | `/v1/schools/{id}/classes` | Create (teacher, school_admin) |
| GET / PATCH | `/v1/classes/{id}` | Read, rename, archive, set join policy, rotate join code |
| GET | `/v1/classes/{id}/members?role=` | Teachers and pupils, with names (staff callers only) |
| POST | `/v1/classes/{id}/members` | Add existing persons |
| DELETE | `/v1/classes/{id}/members/{person_id}` | Remove from class (does not end the school membership) |
| POST | `/v1/classes/{id}/pupils` | Create pupils with PIN logins, one or many (`[{ given_name?, family_name?, pupil_id? }]`). Returns pupil IDs and PINs once, for cards. |
| POST | `/v1/classes/{id}/pupils/import` | CSV upload, same result |
| POST | `/v1/classes/join` | `{ join_code, school_code }` by a signed-in pupil. Makes a person in the class's group if needed. `open` joins now; `approval` waits. |
| POST | `/v1/classes/{id}/join-requests/{person_id}/approve` · `/reject` | Teacher decides |
| POST | `/v1/persons/{id}/pin` | Reset a pupil PIN; returns it once |
| POST | `/v1/classes/{id}/promote` | Roll a class into next year: copy with year+1, same pupils (DINO's `computePromotedGroupId` today) |

## Moving people and classes

| Method | Path | Purpose |
|---|---|---|
| POST | `/v1/persons/{id}/transfer` | `{ to_school_id, class_ids? }`: pupil moves school inside the group. Same person id, history kept. |
| POST | `/v1/class-transfers` | `{ class_ids, to_school_id }`: solo teacher offers classes to a school |
| GET | `/v1/schools/{id}/class-transfers?status=pending` | For the school admin |
| POST | `/v1/class-transfers/{id}/accept` · `/reject` · `/cancel` | Decide; acceptance runs the move and sends `class.transferred` |
| POST | `/v1/persons/{id}/leave` | Pupil or staff leaves the group: status `left`, `delete_after` = +90 days, export offered |

## Guardians

| Method | Path | Purpose |
|---|---|---|
| POST | `/v1/persons/{pupil_id}/parent-code` | Staff (school admin, the pupil's teacher): a single-use code for the pupil's parent, shown once (design 16) |
| POST | `/v1/me/parent-links` | Keycloak token, adults only: `{ code, relationship, responsibility: true, accepted: { terms, privacy } }` |
| GET | `/v1/me/parent-links` | Keycloak token: my children, and the current Terms and Privacy versions |
| GET | `/v1/schools/{id}/parent-links` | School admin: links and open codes |
| DELETE | `/v1/schools/{id}/parent-links/{guardianship_id}` | School admin: remove a link |
| DELETE | `/v1/schools/{id}/parent-codes/{code_id}` | School admin: cancel a code |
| GET | `/v1/persons/{pupil_id}/guardians` | Staff, and the guardians themselves for their own link |
| PATCH | `/v1/guardianships/{id}` | Flags (`can_view_progress`, `receives_reports`, primary contact) |
| DELETE | `/v1/guardianships/{id}` | Revoke (staff) |
| GET | `/v1/me/children` | Context token as guardian: the pupils linked to me in this group |

## Persons

| Method | Path | Purpose |
|---|---|---|
| GET | `/v1/persons/{id}` | Profile within the group (names only to staff, the person and their guardians) |
| PATCH | `/v1/persons/{id}` | Names, translations, external ref |
| POST | `/v1/persons:lookup` | `{ ids: [...] }` → names, for apps rendering rosters (app or staff token) |

## Entitlements and subscriptions

| Method | Path | Purpose |
|---|---|---|
| GET | `/v1/groups/{id}/entitlements?app=dino` | Effective features for the group (any member) |
| GET | `/v1/apps/{app}/entitlements/{group_id}` | Same, for the app's backend |
| GET | `/v1/groups/{id}/subscription` | Plan and status. `?app=` gives that app's plan; `subscriptions` lists the base plan and every per-app plan |
| GET / POST / PATCH | `/v1/platform/plans`, `/v1/platform/plans/{code}/features` | Define plans (platform admin) |
| POST | `/v1/platform/groups/{id}/subscriptions` | Start or change a subscription (offline billing: invoice/PO ref) |
| POST | `/v1/platform/groups/{id}/grants` | Time-limited extras |
| POST | `/v1/groups/{id}/trial` | Start the group's one 7-day trial (built; [07-billing.md](07-billing.md)) |
| POST | `/v1/groups/{id}/checkout` | Paddle checkout for a paid plan (built) |
| POST | `/v1/billing/paddle/webhook` | Paddle subscription events, signature-checked (built) |

## Activity

| Method | Path | Purpose |
|---|---|---|
| POST | `/v1/activity-events` | App token. Batch of up to 500 events. Idempotent on `(app, idempotency_key)`. UMS checks the person is in the group and (if given) the class. |
| GET | `/v1/classes/{id}/activity?from=&to=&type=` | Teacher of the class: events for its pupils |
| GET | `/v1/persons/{id}/activity?from=&to=&app=` | Teacher of one of their classes, school_admin, guardian with `can_view_progress`, the pupil |
| GET | `/v1/classes/{id}/activity/summary` | Counts and latest score per pupil per app |

Event body:

```json
{
  "idempotency_key": "dino:submission:7f3…",
  "person_id": "…", "class_id": "…",
  "type": "activity_completed",
  "occurred_at": "2026-12-03T08:10:00Z",
  "object": {"type": "lesson", "ref": "L-1234", "title": "Cams and followers"},
  "score": 7, "max_score": 10, "duration_seconds": 1260
}
```

## Exports, cancellation and deletion

| Method | Path | Purpose |
|---|---|---|
| POST | `/v1/persons/{id}/exports` | The person, a guardian, or school_admin |
| POST | `/v1/groups/{id}/exports` | Group owner/admin |
| GET | `/v1/exports/{id}` | Status, then a short-lived download link |
| POST | `/v1/groups/{id}/cancel` | Group owner: starts the 90 days |
| POST | `/v1/groups/{id}/reactivate` | Inside the 90 days only |

## Audit and support

| Method | Path | Purpose |
|---|---|---|
| GET | `/v1/groups/{id}/audit-log?actor=&action=&from=` | Group admin |
| POST | `/v1/groups/{id}/support-access` | Group admin allows platform support for N days |
| GET | `/v1/platform/audit-log` | Platform admin |

## Platform admin (Leroy)

| Method | Path | Purpose |
|---|---|---|
| GET | `/v1/platform/school-applications?status=pending` | Queue |
| POST | `/v1/platform/school-applications/{id}/approve` · `/reject` | Approval makes the school (in the applicant's group or a new one, see open question 3) |
| GET / PUT | `/v1/platform/country-consent-rules/{country}` | Age gate table |
| GET | `/v1/platform/groups?q=` | Find a group (names and counts only) |
| POST | `/v1/platform/apps` | Register an app |

## Webhooks to apps

Signed with HMAC-SHA256 (`UMS-Signature` header, timestamp + body), retried
with back-off from the outbox, delivered at least once (apps de-duplicate on
`event_id`). Only for groups whose persons have used the app.

| Event | When | App should |
|---|---|---|
| `membership.changed` | joined, approved, suspended, ended | update its cache, revoke access |
| `class.created` / `class.updated` / `class.archived` | | update rosters |
| `class.members_changed` | pupils/teachers added or removed | update rosters |
| `class.transferred` | class moved group; carries `person_map` | re-key history for persons whose id changed |
| `person.transferred` | pupil moved school in the group | update school |
| `person.updated` | name change | refresh cached display name |
| `person.left` | 90 days start | hide from rosters, keep data |
| `person.deleted` | after 90 days | **delete all data for that person** and confirm with `POST /v1/apps/{app}/deletions/{event_id}/done` |
| `group.cancelled` / `group.deleted` | | the same, for a whole group |
| `entitlements.changed` | plan or grant change | refetch entitlements |
| `export.requested` | an export started | `PUT /v1/exports/{id}/parts/{app}` with its data (JSON or a file) |

UMS records each app's deletion confirmation, so "deleted everywhere" can be
shown and audited.
