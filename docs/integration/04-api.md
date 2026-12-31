# UMS API for apps

Base URL: `https://ums.mr-salih.org`. JSON in and out. Errors are always
`{ "error": "<code>", "message": "<text>", "details"?: {...} }` (see [05-errors.md](05-errors.md)).

**Auth** column: `KC` = `Authorization: Bearer <Keycloak access token>` from your app's
client; `CTX` = `Authorization: Bearer <UMS context token>`; `APP` = `Authorization: Bearer <Keycloak
client-credentials token>` for your app's own client (no person signed in; see the changes feed below).

Names in answers (`given_name`, `family_name`) are for **staff screens only**: show them,
never store or log them. Drop `email` and `username` the moment they arrive.

## Summary

| Method and path | Auth | Who | Use |
|---|---|---|---|
| `GET /health` | none | anyone | `{ ok, schema }`: is UMS up, which migration is live |
| `GET /.well-known/jwks.json` | none | anyone | Keys to verify context tokens |
| `GET /v1/me` | KC | anyone signed in | Account status, legal acceptance, pupil notice |
| `GET /v1/me/groups` | KC | anyone signed in | Groups to choose from |
| `POST /v1/context` | KC | anyone signed in | Get a context token |
| `GET /v1/me/notices` | KC | anyone signed in | Unseen sign-in notices |
| `POST /v1/me/notices/seen` | KC | anyone signed in | Mark notices seen |
| `POST /v1/me/pupil-notice/seen` | KC | pupils | The pupil saw the privacy notice (`pupil_notice` in `GET /v1/me` and `POST /v1/context`) |
| `GET /v1/installation?app=<app code>` | none | anyone | Which sign-in flows your app has ([06-rules.md](06-rules.md) section 7a), and which functions are on for each ([08-functions.md](08-functions.md)). Without `app`, the switches for all apps, which are not your app's answer. `app` = your app code; `flows` = `{ guest, pupil, pupil_parent, teacher, school, teacher_no_school }`, each true or false; `country` (`"GB"`, `"SA"`, or `null` when none is set) and `show_monitoring_notice` (true for the UK and for `null`: show pupils the notice in [06-rules.md](06-rules.md)); `teacher_no_school` = `{ enabled, max_classes, max_pupils, unused_delete_days }` |
| `GET /v1/legal` | none | anyone | Versions and links of the Terms, Privacy Statement and pupil notices |
| `GET /v1/me/apps` | KC | anyone signed in | Apps this account uses |
| `GET /v1/me/export` | KC | anyone signed in | The person's own UMS data (JSON) |
| `GET /v1/me/person` | CTX | anyone | Own name, for "Signed in as" |
| `GET /v1/me/classes` | CTX | teachers, pupils | Classes, join codes, `licensed` |
| `GET /v1/me/year-classes` | CTX | year leaders | The classes in the years they lead |
| `GET /v1/me/licensed-classes` | CTX | staff | The school's class choice for an app |
| `GET /v1/me/children` | CTX | guardians | Their children and classes |
| `GET /v1/me/school-settings` | CTX | anyone | The school's privacy, parent and data-use settings |
| `POST /v1/persons/{id}/parent-code` | CTX | school admin, the pupil's teacher | A single-use code for the pupil's parent (shown once). **Stops with version 1.1**, see below |
| `POST /v1/me/parent-links` | KC | adults | A parent uses the school's code. **Stops with version 1.1**, see below |
| `GET /v1/me/access` | CTX | anyone | What this person may do to pupils' fields through your app |
| `GET /v1/me/entitlements` | CTX | anyone | Plan and features for this person |
| `GET /v1/groups/{grp}/entitlements` | CTX | anyone in the group | Plan and features for the group |
| `GET /v1/classes/{id}/members` | CTX | class teacher, school admin, year leader of that year | Roster |
| `POST /v1/classes` | CTX | school admin | Make a class (teachers are refused) |
| `GET /v1/classes/{id}/join-requests` | CTX | class teacher, school admin | Pupils waiting |
| `POST /v1/classes/{id}/join-requests/{person_id}/approve` | CTX | class teacher, school admin | Let a pupil in |
| `POST /v1/classes/{id}/join-requests/{person_id}/reject` | CTX | class teacher, school admin | Turn a pupil away |
| `POST /v1/classes/{id}/pupils` | CTX | class teacher, school admin | Make PIN-card pupils |
| `POST /v1/persons/{id}/password` | CTX | a teacher of the pupil, school admin | Temporary password for a pupil |
| `POST /v1/persons/{id}/pin` | CTX | a teacher of the pupil, school admin | New PIN for a PIN pupil |
| `GET /v1/persons/{id}/fields` | CTX | whoever the school's access rules allow, incl. the pupil and their parents | One pupil's fields |
| `PUT /v1/persons/{id}/fields/{field}` | CTX | staff the school's access rules allow | Set a pupil's name, a field UMS keeps or one of the school's additional fields |
| `POST /v1/me/exports` | CTX | teacher | Email the teacher a link to their classes' UMS export |
| `POST /v1/schools/{id}/exports` | CTX | school admin | Email the school admin a link to the whole school's UMS export |
| `PUT /v1/apps/functions` | APP | your app's server | Your app's list of functions, with each release ([08-functions.md](08-functions.md)) |
| `GET /v1/apps/changes` | APP | your app's server | People archived, restored or removed in UMS: do the same to your copy |

Not for apps (UMS's own pages do these; link a school admin to
`https://ums.mr-salih.org/school/<school id>` if you want to): school agreement, switching
apps on, choosing covered classes, staff invitations, school export. And **never** call
`POST /v1/classes/join` or link to `/signup` or `/join`: joining a class happens in UMS only.

---

## Account level (Keycloak token)

### `GET /v1/me`

```json
{ "id": "…account uuid…", "email": "…", "username": null, "display_name": "…", "locale": "en",
  "status": "active", "is_platform_admin": false,
  "legal": { "terms": { "current_version": "<version>", "accepted_version": "<version>", "accepted_at": "…", "url": "https://ums.mr-salih.org/legal/terms" },
             "privacy": { "...": "same shape" }, "applies": true, "needs_acceptance": false,
             "accept_url": "https://ums.mr-salih.org/account/terms" } }
```

Use it for `status` and `legal`. Don't keep `email`, `username` or `display_name`.
`legal.needs_acceptance` can be true for school staff, parents, and pupils who signed up on their own; never for
school pupils or a child a parent set up. Check it at sign-in. When it is true, either send the person to
`<accept_url>?app=<your app code>&return_to=<your URL>` (they come back after agreeing), or show links to both documents and a tick box, then:

```http
POST /v1/me/legal/accept
{ "terms": "<current_version>", "privacy": "<current_version>" }
```

`409 not_current_version` if the versions you send aren't the current ones.

### `GET /v1/me/groups`, `POST /v1/context`, notices

See [02-sign-in.md](02-sign-in.md).

### `GET /v1/me/apps`

```json
{ "apps": [ { "app": "db-sim", "name": "Database Practice", "status": "active", "source": "first_sign_in", "granted_at": "…" } ] }
```

---

## Person level (context token)

### `GET /v1/me/person`

```json
{ "id": "…person uuid…", "given_name": "Sara", "family_name": "Example", "group_name": "Westfield High", "group_kind": "school" }
```

In memory only, for the "Signed in as" line.

### `GET /v1/me/classes`

```json
{ "classes": [
  { "id": "5eed0000-0000-4000-8000-000000000c01", "code": "26-10-DT", "name": "Year 10 D&T",
    "subject": "D&T", "year_group": 10, "academic_year": "2026-27", "role": "teacher",
    "school_id": "…", "school_name": "Westfield High", "rollout": "school_wide", "pilot_until": null,
    "join_code": "K7MNP2", "join_url": "https://ums.mr-salih.org/join/K7MNP2",
    "licensed": true }
] }
```

- `role`: `teacher` or `pupil` in that class. `join_code`/`join_url` only for teachers.
- `licensed` is for **the calling app** (the token's `aud`): `true` covered, `false` not
  covered, `null` the school hasn't chosen (= covered).
- Leave `licensed: false` classes out of class lists; refuse new work in them; keep old work
  readable and exportable. A pupil whose classes are all `false`: "Your school hasn't added
  your class to <app>. Ask your teacher."
- A class of a school that has **your app** off isn't in the list (since Dec 30 2026), and a call about it gets `403 app_not_enabled`:
  see [Schools where your app is off](#schools-where-your-app-is-off).
- Re-read at each renewal. Don't store it.
- `code_open`: in a class without a school, `false` while the teacher has closed the class code (its pupils
  can't sign in), else `true`. `null` on every other class.
- `no_school`, `delete_on` and `manage_url` (added Dec 27 2026): `true`, the date (YYYY-MM-DD) the class
  goes if nobody uses it again, and its UMS page (teachers only) for a class without a school, which has
  `school_id`, `school_name`, `join_code`, `join_url` and `licensed` null and its class code in `code`.
  `false`, `null` and `null` on every other class.

### `GET /v1/me/year-classes`

For a `year_leader`: `{ "classes": [ { "id", "code", "name", "subject", "year_group", "academic_year", "school_id", "school_name" } ] }`,
the active classes in the years they lead. Open each with `GET /v1/classes/{id}/members`. Empty where the
school's access rules aren't on or your app is off.

### Schools where your app is off

In a trust, one school may have your app on and another off. Someone who signs in through the first hears nothing about the
people of the second (since Dec 30 2026):

- Its classes aren't in `/v1/me/classes` or `/v1/me/year-classes`, and children who are only at that school aren't in
  `/v1/me/children`. A child at both stays, with only the first school in `school_ids` and only its `classes`.
- New context tokens have no `caps` for that school, and no `pupils` who are only there. A token you already have can be up to 15
  minutes old; the calls here follow the switch at once.
- The roster, join requests, making a class or pupils, password and PIN resets, pupil fields, and parent links and codes answer `403 app_not_enabled` to its
  own staff. A teacher who shares a pupil with a school that has your app on can still reset that pupil's PIN or password.
- `GET /v1/me/school-settings` still lists the school, with `app_on` `false`.
- **Off is not deleted.** Nothing goes on `GET /v1/apps/changes`, so delete nothing. When the school switches you on again, the same
  people, classes and schools come back with the same ids.

### `GET /v1/me/licensed-classes?app=<code>`

`app` defaults to the calling app.

```json
{ "app": "material-shop", "schools": [
  { "school_id": "…", "limit": 20, "chosen": true, "class_ids": ["…", "…"] } ] }
```

`chosen: false` = every class covered. `limit` = the plan's cap across the school (`null` = no cap).

### `GET /v1/me/school-settings`

The settings of the schools this person belongs to in the token's group (for a parent, their
children's schools). Only the school changes them, in UMS.

```json
{ "schools": [ { "school_id": "…", "app_on": true,
  "pupils": { "leaderboards": false, "rankings": false, "sharing": false },
  "parents": { "access": true, "averages": { "on": false, "min_group": 10, "average_only": true },
    "sees": { "scores": true, "practice": true, "topics": true, "working_out": false, "written_answers": false, "averages": false } },
  "data_use": { "anonymised": false, "identifiable": false, "min_pupils": 10 },
  "join": { "names": false, "email": false } } ],
  "home": null,
  "pupil": { "older": false, "older_from_year": 9, "in_totals": false } }
```

- `app_on` (added Dec 30 2026): `true` while **your app** is on at that school: approved by a site admin, and switched on by the
  school. The same rule as signing in to your app. Show a parent nothing from a school where it isn't `true`: in a trust, a parent
  let in through one school may have a child at another that has your app off. **Missing means off**, and so does a school that
  isn't in the list. It is live, so a switch-off shows at your next request. It says nothing about the licence (see entitlements).
- `pupils`: leaderboards, rankings and showing a pupil's work to other pupils. All start
  `false`. Don't offer a feature that is `false`, and don't give pupils a switch for it.
- `parents.access: false`: show parents nothing from that school (UMS already leaves those
  children out of `/v1/me/children` and the token).
- `parents.sees` (added Dec 30 2026; `written_answers` Dec 31): the items this school lets a linked parent see, as **final answers**: all `false` while
  parent access is off. What each means is in [06-rules.md](06-rules.md) section 6a. A missing name is off. For a
  pupil at two schools, go by the school the work belongs to. A parent whose child is at no school (a home account) sees scores, practice
  and topics only.
- Schools with parent access off are listed too, so read the answer rather than the fact that a school is there.
- `parents.averages`: show parents a class or school average only when `on`, only for groups
  of `min_group` or more pupils, and only the average (no rankings, highest or lowest).
- `data_use`: count the school's data in anonymous totals only while `anonymised` is true (off until the
  school opts in). Never name a school, and never make a total of fewer than `min_pupils` pupils;
  anything that names the school only while `identifiable` is true.
- `join`: whether the school's class joins ask for names (off to start). `email` is always `false`:
  joining never asks a pupil for an email address.
- `home`: for a home account (no school), `{ "pupils": { leaderboards, rankings, sharing } }`,
  always all `false`: nobody can switch them on for a home account. `schools` is then `[]`.
- `no_school`: in a class without a school, `{ "pupils": { … all false }, "teacher_messages": false,
  "data_use": { "anonymised": false, "identifiable": false } }`, else
  `null`. `schools` is then `[]`.
- `pupil.in_totals`: whether this pupil's work may go into anonymous totals: `false` until the school opts in,
  and `false` if the pupil or a parent objected. Leave them out of every total made while it is `false`.
- `pupil.older`: show the older-pupil notice, and any setting a pupil may change themselves, only
  when `true` (school pupils from Year 9; UMS holds no ages).
- Re-read at each renewal. Don't store it.

### Parents link by email, not by code (version 1.1)

Schools type each parent's email address in UMS, and UMS sends the parent an email with a link (since Dec 30 2026 on the preview;
on live when version 1.1 opens it). There the older codes stop at the same moment:

- `POST /v1/persons/{id}/parent-code` and `POST /v1/me/parent-links` answer `410 parent_codes_stopped`. Show `message`, and for staff
  link to `details.url`. Take the buttons for parent codes out of your app.
- `GET /v1/schools/{id}/parent-links` keeps its shape, with `codes` always `[]`.
- **Parents who linked with a code stay linked**, with the same ids. `GET /v1/me/children`, the `guardian` capacity, removing a link and
  the school settings don't change, however the parent was linked.

### `GET /v1/me/children` (guardians)

```json
{ "children": [ { "person_id": "…", "given_name": "Sara", "family_name": "Example",
  "username": null, "relationship": "mother", "can_view_progress": true,
  "school_ids": [ "…" ],
  "classes": [ { "code": "26-10-DT", "name": "Year 10 D&T" } ] } ] }
```

- Show a child's progress only when `can_view_progress` is true (nothing in UMS sets it to false today), and then only the items in
  `parents.sees` of `GET /v1/me/school-settings` for the school the work belongs to.
- `username` is there only for a child with no name in UMS, so that a parent can tell two children apart. Otherwise `null`.
- `school_ids`: the child's schools that have your app on; empty for a home account. `classes` are only of those schools, and a child
  whose schools all have your app off isn't in the list (since Dec 30 2026).
- A child is left out as soon as the school removes the link or switches parent access off. This list is live; the `guardian` cap in a
  token you already have can be up to 15 minutes old, so ask this list before you show a child's work.

### `GET /v1/groups/{grp}/entitlements?app=<code>`

`{grp}` must be the token's `grp` (otherwise `404`).

```json
{ "group_id": "…", "app": "material-shop",
  "subscription": { "app": "material-shop", "plan_code": "materials-shop-school", "plan_name": "School Licence",
    "tier": "paid", "source": "paddle", "is_trial": false, "starts_at": "…", "ends_at": "…",
    "trial_days_left": null, "payment_status": "active" },
  "features": { "max_classes": 20, "max_classes_scope": "school", "max_pupils_per_class": 30,
    "live_games": true, "pupil_history": true, "homework": true } }
```

Use `features` for limits. The answer is the school's plan for your app, or else its base
plan (which covers every app). `subscription: null, features: {}` = no plan. Refetch when
the token's `ent` changes. `GET /v1/me/entitlements?app=<code>` gives the same for the person.
Your app has no pricing, trial or checkout code.

---

## Teacher tools (context token)

### `POST /v1/classes`

School admins only. A teacher gets `403 school_admins_only`, so don't show teachers this action.
School admins can also make classes, choose their teachers and archive them at `<UMS>/school/<school id>`;
new and changed classes reach your app through `/v1/me/classes` and the context token as usual.

```json
{ "name": "Year 10 D&T", "code": "26-10-DT", "subject": "D&T", "year_group": 10,
  "academic_year": "2026-27", "school_id": "…optional if the school admin is at one school…" }
```

`201`:

```json
{ "class": { "id": "…", "school_id": "…", "group_id": "…", "name": "Year 10 D&T", "code": "26-10-DT",
  "join_code": "K7MNP2", "join_policy": "approval", "status": "active",
  "join_url": "https://ums.mr-salih.org/join/K7MNP2" },
  "note": "Renew the context token to see this class in caps." }
```

Refusals: `403 school_admins_only`, `403 school_not_verified`, `403 forbidden`, `403 school_read_only`, `400 bad_request`.

### `GET /v1/classes/{id}/join-requests`

```json
{ "access_rules": "off",
  "requests": [ { "person_id": "…", "given_name": "Ali", "family_name": "Example", "asked_at": "…" } ] }
```

The names follow the school's access rules, as in the roster below: once a school is `on`, a row has `given_name` and `family_initial`
for most teachers, and `family_name` is `"restricted"`. Show "Ali E.".

### `POST /v1/classes/{id}/join-requests/{person_id}/approve` (or `/reject`)

No body. `{ "class_id": "…", "person_id": "…", "status": "active" }` (or `"rejected"`).
Every join waits for a teacher: there is no automatic entry.

### `GET /v1/classes/{id}/members`

```json
{ "class": { "id": "…", "code": "26-10-DT", "name": "Year 10 D&T" },
  "capacity": "teacher:class:…",
  "members": [ { "person_id": "…", "given_name": "Ali", "family_name": "Example", "role": "pupil",
                 "email": null, "username": "ali.e", "pupil_code": "AE12" } ] }
```

Drop `email` and `username` on arrival. `pupil_code` (the school's own pupil id) is for staff screens only.

In a class without a school a pupil's `given_name` is the made-up name ("Red Goose"), `username` is
`k7mnp2.red-goose`, and `family_name`, `email` and `pupil_code` are null. Reading the roster counts as the class
being used, which starts its 90 days again, so do a normal read when the teacher opens the class, not on a timer.
To read the list for any other reason (every class at once, a report), add `?use=false`: the answer is the same
and it doesn't count as use. `GET /v1/me/classes` never counts.

**Pupil data access rules** (being switched on one school at a time). The response also has
`"access_rules": "off" | "shadow" | "on"`. Once a school is `on`, each pupil row has only what the
school's rules allow the signed-in person, and what the school approved for your app:

- A field they may not see has the value `"restricted"` and is listed in the row's `restricted`
  array. It looks the same whether the real value is empty or not. Show it as withheld; never
  treat the word as a real value.
- By default everyone gets only a first name and `family_initial` (e.g. `"E"`), and teachers also
  get `username` for their own classes' pupils; `family_name`, `email` and `pupil_code` come back
  `"restricted"` unless the school adds a rule.
  Show pupils as "Ali E." in class lists.
- Pupils they can't reach at all are left out.
- If UMS can't check the rules it refuses with `503 access_check_failed` rather than send data.

Once on, rows also carry the fields UMS keeps that today's roster doesn't, such as
`learning_support_plan` (On Learning Support Plan: `true`, `false` or `null`). It is in the
**sensitive** group, encrypted in UMS, and by default only school admins may see or set it, through an
app the school approved for the sensitive group. Everyone else gets `"restricted"`.

**The school's additional fields.** A school admin can add fields of the school's own (house points, a
target grade) and say which roles see and change each. Once a school is `on`, the answer has
`additional_fields`, the ones this person can meet through your app, and each pupil row has a value under
each `key`:

```json
"additional_fields": [ { "key": "own_4f0a91c2d7e3", "label": "House points", "kind": "number", "subject": null, "secure": false } ]
```

- Build the screen from this list: use `label` as the heading and `kind` (`text`, `number`, `yes_no`) for the
  input. Keys and labels differ at every school, so never write one into your code.
- Your app gets them only if it asks for the `additional` scope (and `sensitive` for secure ones) and the
  school approves it. Tell Leroy which actions you need.
- **Never turn them into a ranking, leaderboard or comparison between pupils**, unless the school's
  `rankings` or `leaderboards` setting is on. Never store or log a value.

### `GET /v1/persons/{id}/fields`

One pupil's fields as the signed-in person may see them: staff by the rules, a pupil for themselves, a
parent for a linked child.

```json
{ "person_id": "…", "schools": [ { "school_id": "…",
  "fields": { "given_name": "restricted", "own_4f0a91c2d7e3": 12, "...": "…" },
  "restricted": [ "given_name", "…" ],
  "additional_fields": [ { "key": "own_4f0a91c2d7e3", "label": "House points", "kind": "number", "subject": null, "secure": false } ] } ] }
```

`404` when they reach nothing of this pupil: for a pupil or parent that is also the answer when the school has
opened no field to them, so show nothing. For the names of a parent's children keep using `GET /v1/me/children`.

### `PUT /v1/persons/{id}/fields/{field}`

`{field}` is `given_name`, `family_name`, `learning_support_plan` or an additional field's `key`. The value is text
(up to 500 characters), a number, or `true`/`false`, as its `kind` says. By default only school admins change names.
Pupils and parents can never change a field. Many changes by one person in a short time are flagged.

Body `{ "value": true }` (`null` clears it). Allowed only when the pupil's school is on and the rules
let the signed-in person, through your app, create (no value yet), update or delete it.
`200 { "person_id": "…", "field": "learning_support_plan", "action": "create", "value": true }`.
Never store or log the value.

### `GET /v1/me/access`

```json
{ "app": "dino",
  "schools": [ { "school_id": "…", "mode": "on",
                 "rules": [ { "role": "teacher", "reach": "own_classes", "field_group": "basic",
                              "fields": ["family_initial", "given_name"],
                              "actions": ["read"] },
                            { "role": "teacher", "reach": "own_classes", "field_group": "sign_in",
                              "fields": ["username"],
                              "actions": ["read"] } ] } ] }
```

The rules that apply to the signed-in person through your app, already cut down to what the
school approved for it. `reach` is `own_classes` (pupils in the person's classes), `year_group` (the years they lead) or `school`.
Each school also has `additional_fields`: the same list as a roster's, with `role`, `reach` (also `self` or
`children`) and `actions` for each. A parent gets their children's schools.
For debugging and for hiding buttons; UMS checks again on every call.

### `POST /v1/classes/{id}/pupils` (PIN-card pupils)

Body: one object or a list (1 to 60): `{ "given_name": "Ali", "family_name": "Example", "pupil_id": "AE12" }`. All three
are optional: `{}` makes a pupil with no name and an id UMS picks. Where your page lets a school type its own ids, tell it that ids in order
are easier to guess (added Dec 30 2026). Ask for a name only if the school needs it.
`201 { "pupils": [ { "person_id": "…", "school_code": "westfield", "pupil_id": "AE12", "username": "westfield.ae12", "pin": "123456" } ], "note": "PINs are shown once. Print the cards now." }`.
Show the PINs once for printing. Never store or log them. At a school whose access rules are on, the person needs
`create` on `given_name` (and on `family_name` or `family_initial`, if you send a family name) through your app;
teachers have it by default and a school can switch it off (`403 forbidden`). Refused unless the school's `data` is `active` or `pilot`.

### `POST /v1/persons/{id}/password`

No body. `{ "username": "ali.e", "temporary_password": "abcde-fghjk", "note": "Shown once. …" }`.
Pupils only (`409 not_a_pupil` for staff). At a school whose access rules are on, the person needs `update` on
`username` through your app; teachers have it by default for their own classes and a school can switch it off. Keycloak makes the pupil choose a new password
at the next sign-in, and UMS gives the pupil a notice saying who reset it.

`409 used_elsewhere` (since Dec 30 2026): the pupil's login also opens something outside this school group, such as a home
account, a parent's link or another school, so nobody at one school can reset it. Show `message`: it says who can.
`details.reset_by` is `own_email` ("Forgot your password?" on the sign-in page), `parent` (the parent who made their home account)
or `mr_salih` (they write to us). A pupil in one or more schools of the same group is never refused for this.

### `POST /v1/persons/{id}/pin`

No body. `{ "username": "westfield.ae12", "pin": "654321", "note": "Shown once. …" }`. Same rules as above.

### `POST /v1/me/exports`

Body `{ "school_id"?: "…", "class_ids"?: ["…"] }`. `202 { "export": { "id", "classes", "expires_at" }, "emailed_to": "a***@school.example" }`.
UMS emails a single-use 24-hour link to the teacher's **school** address. Opening it needs a fresh
sign-in with the password and an authenticator app code, and every download is emailed to the
school's admins (GDPR rule 14). The file also has your app's work if UMS has your export address: see
[Your app's part of an export](#your-apps-part-of-an-export).

### `POST /v1/schools/{id}/exports`

No body. `202 { "export": { "id", "kind": "school", "expires_at" }, "emailed_to": "a***@school.example" }`.
The same emailed link for a school admin, for everything UMS keeps about the school. Your app
never receives the data. The old `GET /v1/schools/{id}/export` answers `410 export_link_required`.

---

## App level (client-credentials token)

### `GET /v1/apps/changes?after=<id>&limit=500`

GDPR rule 13 (Leroy, Dec 20 2026): when UMS archives or removes a person, your app does the
same to its own copy. Poll this **every hour** from your server. If your
app hasn't read it for 24 hours, UMS sends mr-salih.org an alert (design rule 15).

Get the token from Keycloak with your app's own client (it needs **Service accounts** on; ask
Leroy, checklist A1):

```
POST https://auth.mr-salih.org/realms/mrsalih/protocol/openid-connect/token
grant_type=client_credentials&client_id=<app code>&client_secret=<secret>
```

A person's token is refused (`403 app_token_required`). Answer:

```json
{
  "changes": [
    { "id": 1041, "occurred_at": "2026-12-20T17:40:00Z", "person_id": "…", "group_id": "…",
      "school_id": "…", "role": "pupil", "change": "archived", "reason": "left_school" },
    { "id": 1042, "occurred_at": "2026-12-20T17:41:00Z", "person_id": "…", "group_id": "…",
      "school_id": null, "role": null, "change": "removed", "reason": "rights_request" }
  ],
  "next_after": 1042,
  "more": false
}
```

- Keep `next_after` and send it as `after` next time (start with `after=0`). While `more` is
  true, ask again straight away. Optional `since=<ISO time>` skips older rows. `limit` is 1 to 1000.
- `archived`: the person can no longer use your app at that school (`school_id` set), or
  anywhere (`school_id` null: their login was switched off). Archive them: no sign-in, hidden
  from lists. Keep their work only while the school may still ask for it (at most 90 days).
- `restored`: un-archive.
- `removed`: the person is deleted from UMS. Delete **everything** you hold for that
  `person_id` at once (your F2 command), including files and backups as they roll over.
- Every row also has `class_id` (added Dec 27 2026), null except where a whole class without a school went. Then
  there is a `removed` row for each pupil, with reason `class_unused_90_days` or `class_deleted`, and after them
  one row with `change: "class_removed"`, the same reason and `class_id`, also when no pupils were left. On
  `class_removed`, delete what you hold for the class. Its `person_id` is the class's teacher, who is **not**
  removed: don't delete them. Ignore any `change` you don't know. `class_pupil_removed` is one pupil of such a class; `class_teacher_removed` is its
  teacher's own account, so also delete what only the teacher had, such as tests never set.
- A teacher without a school who closes their account (added Dec 28 2026) is `archived` with every one of their pupils,
  reason `login_suspended`, and `POST /v1/context` answers `403 account_not_active` for them. The `removed` rows come
  within 90 days. If they change their mind first, each gets a `restored` row, so delete nothing on `archived`.
- A home account that a site admin paused or suspended (added Dec 28 2026) is `archived` with reason `home_paused`:
  no sign-in, but **keep all their work**, however long it takes, until a `restored` or `removed` row comes.
- A whole school deleted (added Dec 29 2026): after the `removed` rows of its people comes **one** row for the school:

  ```json
  { "id": 1050, "occurred_at": "2026-12-29T04:00:00Z", "person_id": "00000000-0000-0000-0000-000000000000",
    "group_id": "<the school's group>", "school_id": null, "role": null, "class_id": null,
    "change": "group_removed", "reason": "school_data_deleted" }
  ```

  Delete **everything** you still hold for that `group_id`: tests teachers made, set work, settings. Go by
  `change`, not by `reason`. `person_id` is all zeros and is nobody. A trust with several schools in one group is
  one row. You get it if your app was ever switched on at the school, or anyone there used it. Schools deleted
  before a server has this version have no such row.
- You see only people whose school ever had your app switched on (also if it is off now, so go on asking after a switch-off), whose login used your app, or, for a class
  without a school, everyone in it while your app takes such classes. If a site admin unticks your app for them
  later, you still get the rows for the pupils of every teacher who has used your app, so that nothing is left behind.
  Switching your app off at a school writes no row, and never means "delete". A row is dated when it is added, so one may name
  someone you were told of before: deleting twice must do no harm.
  Rows hold ids only. UMS keeps them for about 400 days, so don't stop polling for longer.

### Your app's part of an export

A school's or teacher's bulk export is only ever UMS's emailed link (design rule 14), so your app never offers one
itself. When someone opens their link and presses Download, UMS asks your app for its part and puts it in the same file,
under `apps.<your app code>`. A site admin sets your address at Site admin > Apps > Sign-in settings > **Export
address** (each country's UMS has its own). UMS then calls it, server to server:

```http
POST https://<your app>/api/ums/export
Content-Type: application/json

{ "request": "<token>" }
```

The token is a JWT signed like a context token (RS256, same JWKS). Check the signature and all of these:

| Part | Value |
|---|---|
| header `typ` | `app-export+jwt`; refuse any other, such as a person's context token |
| `iss`, `aud` | as in a context token (`aud` is your app code) |
| `sub` | person id of whoever asked for the export |
| `grp` | the group id |
| `jti` | new each time: accept it once |
| `exp` | 2 minutes away |
| `scope` | `school` (everything of the group) or `classes`. A school in a trust gets `classes`, with only its own, when its school admin exports |
| `classes` | only for `classes`: `[{ "id": "<class id>", "pupils": ["<person id>", …] }]`, the classes the teacher teaches and the pupils in them now |

Answer `200`, `Content-Type: application/json`, with one JSON object. Stream it if it is large; UMS takes up to 500 MB and
waits 2 minutes in all. If you can't finish, break the connection, so that UMS doesn't take half for the whole. On
anything else UMS tells the person that your app's work is missing, and their link still works. UMS may ask again
with a new token, so log each request (ids only).
For a whole school UMS asks every app that was ever switched on or off there; for classes, only apps that are on.
