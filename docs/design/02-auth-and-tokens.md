# Authentication, group context and tokens

## Split of jobs

| | Keycloak (one realm, `mrsalih`) | UMS |
|---|---|---|
| Passwords, PINs, email verification, password reset, brute-force lockout | ✓ | |
| Google / Microsoft sign-in (later) | ✓ identity providers | which schools allow them (`school_sign_in_method`) |
| Who someone is in a group, their roles, classes, children | | ✓ |
| The token an app uses to decide what someone may do | | ✓ (the **context token**) |
| Login events | emits them | stores them as `activity_event` |

Keycloak knows only accounts. It has no groups, schools, roles or classes, so
there is nothing to keep in sync beyond the account itself.

## Sign-in methods

| Who | How | Keycloak |
|---|---|---|
| Teachers, parents, adults | email + password | standard browser flow |
| mr-salih.org staff | the same, `@mr-salih.org` email | standard |
| Older / self-signup pupils | email + password | standard, plus the age gate in UMS |
| Teacher-made pupil logins | school code + pupil ID + PIN | custom authenticator (below) |
| Later | Google, Microsoft | identity providers, matched to schools by domain/tenant |

### Pupil PIN login

A realm password policy is realm-wide, so a 6-digit PIN cannot simply be a
password. Proposal:

- Keycloak username = `<school.short_code>.<pupil_id>`, e.g. `westfield.ak7`.
  The pupil ID is unique within the school; the teacher may type their own.
- A small Keycloak extension adds a `pin` credential type and an authenticator
  for a second browser flow ("Pupil card sign-in") that asks for school code,
  pupil ID and PIN. Brute-force detection applies as usual (pupils share school
  IPs, so lock per account, not per IP).
- PINs are set and reset by teachers through UMS (UMS calls the Keycloak admin
  API). A new PIN is shown once, for printing on a pupil card.

This is the one piece of Keycloak custom code in the design. It needs a short
spike (open question 2).

## After sign-in: picking a group

```
App ──OIDC──> Keycloak ──id/access token (sub = keycloak_sub)──> App
App ──POST /v1/context {group_id?}  + Keycloak token──> UMS
UMS ──context token (one group, one person)──> App
```

1. The app does a normal OIDC code + PKCE login against Keycloak.
2. It calls `GET /v1/me/groups` with the Keycloak access token. UMS returns
   the groups where this account has an active person.
3. One group: the app uses it. Several: the app shows a picker (UMS also
   offers a hosted picker page apps can redirect to).
4. The app calls `POST /v1/context` with the chosen `group_id` and gets a
   **context token**.
5. Switching group = asking for a new context token. No new Keycloak login.

### Why UMS issues the context token

- Group, person and roles change often (a teacher approved, a pupil moved).
  UMS owns that data, so the token is built from it directly.
- Keycloak stays stock apart from the PIN authenticator.
- An alternative is Keycloak's *Organizations* feature (groups as
  organizations, `organization:<alias>` scope). It would put the group in the
  Keycloak token, but means syncing every group, including every solo teacher
  and personal pupil group, into Keycloak, and still would not carry person
  ids or capacities. Not recommended; noted for review.

### The context token

RS256 JWT, `typ: at+jwt`, signed by UMS, keys at `GET /.well-known/jwks.json`.
Lives 15 minutes; the app renews it with its Keycloak refresh token +
`POST /v1/context`. Same rules DINO's Kerf tokens follow today
(`docs/KERF-SSO.md` in planner-004).

| Claim | Value |
|---|---|
| `iss` | UMS origin |
| `aud` | the app's code, e.g. `dino` |
| `sub` | `person_id`. **Apps key their data on this.** |
| `acct` | `account_id`. Apps should not store it; it is there for support. |
| `grp` | `group_id` |
| `caps` | the person's capacities in this group (below) |
| `ent` | entitlement version, e.g. `"2026-12-03T01:00:00Z"`; the app refetches entitlements when it changes |
| `iat`, `nbf`, `exp`, `jti` | as usual |
| `sid` | Keycloak session id, so sign-out can end every context |

Never names, emails or dates of birth: tokens end up in logs and browser
storage. Apps that may show names (teachers, staff) fetch them from the API.

`caps` is a list, one entry per capacity, never merged:

```json
"caps": [
  {"r": "teacher", "school": "…uuid…", "classes": ["…", "…"]},
  {"r": "school_admin", "school": "…uuid…"},
  {"r": "guardian", "pupils": ["…person uuid…"]},
  {"r": "group_admin"}
]
```

A person with many classes may get `"classes": "*"` meaning "ask the API";
the cut-off (e.g. 50) keeps tokens small.

### App-to-UMS calls

Apps call UMS server-to-server with a Keycloak client-credentials token for
their own client (`dino-backend`). UMS maps the client to `app.code` and allows
only what that app needs: post activity events, read rosters for groups whose
users have used the app, read entitlements, acknowledge webhooks.

## Permissions by capacity

Every request is checked against **one** capacity at a time. UMS tries the
caller's capacities in turn, uses the first that allows the action, and writes
that capacity to the audit log. It never adds up capacities.

Example: Ms Noor teaches 7A and is the mother of Sara in 7A.

- Viewing Sara's activity: allowed as `teacher:class:7A` (and also as
  `guardian:pupil:Sara`). UMS records whichever it matched first, teacher
  first. Either way the answer is the same.
- Editing Sara's guardian contacts: not allowed as teacher, allowed as
  guardian for her own link only.
- Viewing Sara's brother in 9C, whom Ms Noor does not teach: allowed only as
  guardian, and recorded so.

Apps follow the same rule with the `caps` claim.

### Rules (first cut)

| Action | Allowed capacities |
|---|---|
| Create classes in own solo group | owner of that group |
| Create classes in a school | teacher or school_admin of that school |
| Add/remove pupils, reset PINs | teacher of the class, school_admin |
| Approve teacher join requests | school_admin, group admin |
| Approve pupil join requests to a class | teacher of the class |
| Invite / confirm guardians | teacher of one of the pupil's classes, school_admin |
| View a pupil's activity | teacher of one of the pupil's classes, school_admin, guardian with `can_view_progress`, the pupil |
| Move a pupil between schools in the group | group admin, or school_admin of both schools |
| Subscriptions, plans, grants | platform admin (Leroy) |
| Approve new schools | platform admin |
| See inside a group as platform admin | only during a `support_access` window |

## Sign-out and revocation

- Sign-out at Keycloak ends the session; UMS listens for Keycloak's logout
  event and refuses to renew context tokens for that `sid`.
- Removing a membership or a class takes effect at the next renewal (at most
  15 minutes). Webhooks tell apps at once if they want to act sooner.
- A suspended or deleted account cannot get a context token.
