# The context token

An RS256 JWT signed by UMS. Header: `{ "alg": "RS256", "typ": "at+jwt", "kid": "…" }`.
Keys: `GET https://ums.mr-salih.org/.well-known/jwks.json`. Life: 15 minutes.

## Example payload

```json
{
  "iss": "https://ums.mr-salih.org",
  "aud": "db-sim",
  "sub": "5eed0000-0000-4000-8000-00000000a001",
  "acct": "5eed0000-0000-4000-8000-00000000c001",
  "grp": "5eed0000-0000-4000-8000-000000000001",
  "caps": [
    { "r": "teacher", "school": "5eed0000-0000-4000-8000-000000000101",
      "classes": ["5eed0000-0000-4000-8000-000000000c01", "5eed0000-0000-4000-8000-000000000c02"] },
    { "r": "school_admin", "school": "5eed0000-0000-4000-8000-000000000101" }
  ],
  "ent": "2026-12-05T12:53:00.000Z",
  "sid": "keycloak-session-id",
  "data": "active",
  "flow": "school",
  "iat": 1796000000, "nbf": 1796000000, "exp": 1796000900,
  "jti": "…uuid…"
}
```

## Claims

| Claim | Meaning | What your app does with it |
|---|---|---|
| `iss` | UMS's address | Must equal `https://ums.mr-salih.org`. |
| `aud` | Your app code | Must equal your app code. Reject other audiences. |
| `sub` | **person_id**: this account in this group | **The key for all your data about this person.** |
| `acct` | account_id (the login, across groups) | Don't store it. For support only. |
| `grp` | group_id (the tenant: a school, or a trust of schools) | Your tenant key. |
| `caps` | Capacities in this group (below) | Permissions. |
| `ent` | Entitlement version (a time) | When it changes, refetch `/v1/groups/{grp}/entitlements?app=<code>`. |
| `sid` | Keycloak session id | Optional: tie your session to it. |
| `data` | The school's data agreement state (below) | Gate writes and pupil features. |
| `flow` | How this person got in: `school`, `teacher_no_school`, `pupil` or `pupil_parent` (added Dec 30 2026). A parent of a school pupil has `school` | Look up the functions that are on ([08-functions.md](08-functions.md)). Missing = an older UMS: every function is off. |
| `iat` `nbf` `exp` `jti` | Standard | Verify `exp` and `nbf`. |

The token never carries names, emails, usernames or dates of birth. A person in two
groups has two different `person_id`s, one per group.

## `caps`

A list, one entry per capacity, only for schools that have your app on. **Never merge them.** Check one capacity at a time and,
if you log the decision, log which capacity allowed it.

| `r` | Other fields | Meaning |
|---|---|---|
| `teacher` | `school`, `classes` | Teaches these classes at this school. `classes` may be `"*"` (more than 50): then read `/v1/me/classes`. |
| `pupil` | `school`, `classes` | A pupil in these classes. |
| `school_admin` | `school` | Runs this school. |
| `year_leader` | `school`, `years` (e.g. `[7, 8]`) | Leads these years: the pupils in them, in every class (added Dec 22 2026). Their classes are in `GET /v1/me/year-classes`, only at a school whose access rules are on. Often also has a `teacher` cap. |
| `technician` | `school` | Staff, no classes. |
| `librarian` | `school` | Staff, no classes (added Dec 10 2026). What a librarian may do in your app is your app's choice: by default treat it like `technician`. |
| `guardian` | `pupils` (person ids) | Parent of these pupils. A teacher can also be a parent: then both caps are there, and each allows only its own. A link the school removed, or parent access switched off, leaves the token at its next renewal (15 minutes at most); `GET /v1/me/children` shows it at once. |
| `group_owner`, `group_admin`, `group_billing` | none | Runs (or pays for) the whole group (trust). |
| `home_pupil` | none | A pupil who made their own account (only on an installation with self sign-up on, e.g. the UK; added Dec 20 2026). No school, no classes, no teacher, no guardian. It is the only cap in their token. Keep their settings private by default, offer no payments to them, and never link them to a school's data. Your app gets them only if the site admin ticked "Takes pupils who signed up on their own" for it. |

Other roles may be added later: ignore any `r` you don't know.

**Each school has its own roles** (Dec 14-15 2026). A school's admin (or the site admin) can:

- **archive** a standard role (`teacher`, `year_leader`, `technician`, `librarian`, `pupil`; never
  `school_admin`). Everyone there loses it, so their next token has no cap for it. Don't assume
  every school has technicians, librarians or even pupils.
- **rename** a role to the school's own name. The key, and so `r`, never changes: a "Tutor" is
  still `r: "teacher"`. Key your logic on `r`, never on a name.
- **add** a role of its own. Its key starts with `custom_` (e.g. `custom_exams_officer`), and its
  cap is `{ "r": "custom_exams_officer", "school": "<id>", "name": "Exams officer" }`. It is a
  staff role with no classes. `name` is the school's name for it and can change; `r` can't.
  Ignore it unless your app has a reason to use it, and then treat it like `technician`.

Nothing else changes: the standard caps, and "staff = any school role but `pupil`", mean what
they did. Apps never add or change roles (that is UMS's job), so there is nothing to call.

Example: "may this person see class X's work?"

```js
const canSeeClass = (caps, cls) =>
  caps.some(c => c.r === "teacher" && (c.classes === "*" ? c.school === cls.school_id : c.classes.includes(cls.id)))
  || caps.some(c => c.r === "school_admin" && c.school === cls.school_id);
```

A class made with `POST /v1/classes` shows in `caps` only after the next renewal.

## `data`: the school's data agreement

Every app with personal data works under the school's data agreement (the school is the
controller, mr-salih.org the processor).

| `data` | Meaning | Your app |
|---|---|---|
| `active` | Agreement in force | Normal. |
| `pilot` | School-level pilot (e.g. until 30 June 2027) | Exactly like `active`. |
| `none` | No agreement yet. Only staff can get here. | Staff may sign in and set up. Hide or disable pupil features with "Your school needs to sign its data agreement in UMS first." |
| `read_only` | Agreement ended under 12 months ago | **Refuse every write server-side** (`403 school_read_only`). Reading, opening and exporting still work. Banner on every page: "Your school's agreement with mr-salih.org has ended. You can look at and download work, but not change it." |
| `home` | A pupil who signed up on their own (`home_pupil`): no school, so no school agreement. mr-salih.org is the controller. | Normal, but no school features: no classes, teachers, rosters or school reports. |
| `no_school` | A class run by a teacher without a school (added Dec 27 2026; only apps ticked for it). The caps are the usual `teacher` and `pupil`, with `school: null` and always a list of `classes`. mr-salih.org is the controller. | Normal, with the limits in [06-rules.md](06-rules.md), 1a: no messages or comments to pupils, no leaderboards. |
| missing or unknown | Older UMS | Treat as `active`. |

After 12 months in `read_only`, UMS refuses sign-in (`403 school_data_expired`) and then
deletes the school group. Your app must then delete its copy (see [06-rules.md](06-rules.md)).

`GET /v1/me/groups` shows the same state as `data_state`, with `read_only_until`.
