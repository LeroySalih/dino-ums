# Function switches

The contract between UMS and every app for company design rule 38: each function of an app is switched on or
off in UMS, for each sign-in flow. Sign-in flows themselves are rule 37 ([06-rules.md](06-rules.md) section 7a).

A **function** is a whole thing people can do, such as setting tests, AI marking or class reports. It is not a page
or a button. An app has perhaps 5 to 10. A **flow** switch decides whether someone gets in. A **function** switch
decides what they can use once they are in.

Three steps:

1. Your app keeps **one list** of its functions in its code.
2. Each **release** sends that list to UMS. New functions start switched off.
3. Your **server** asks UMS every 10 seconds which are on, and refuses the rest.

Your app has no release switches of its own, and no page that sets them. Settings a teacher chooses for a class, such
as which questions to set, are not switches and stay in your app.

## 1. The list in your code

```json
[
  { "code": "set-tests", "name": "Set tests", "description": "A teacher sets a test for a class and sees the results." },
  { "code": "practice", "name": "Practice", "description": "Pupils practise on their own." },
  { "code": "ai-marking", "name": "AI marking", "description": "A computer marks written answers.", "flows": ["school"] }
]
```

| Field | Rule |
|---|---|
| `code` | 2 to 40 lower-case letters, digits or `-`, starting with a letter. **Never change or reuse one**: UMS keeps the switches under it |
| `name` | 1 to 60 characters. The site admin sees it |
| `description` | 1 to 200 characters, plain words: what people can do with it |
| `flows` | Optional. The flows that may ever have this function. Leave a flow out when a design rule forbids it, or the function makes no sense there: nobody can then switch it on. Left out altogether = every flow UMS allows |

The flows here are `guest`, `pupil`, `pupil_parent`, `school` and `teacher_no_school`. There is no `teacher`: it is only
the act of joining a school's class, and those pupils then use your app under `school`. Parents of school pupils are
`school` too.

**Codes with a fixed meaning.** If your app has one of these functions, use this code. UMS never allows the flows a
design rule forbids:

| Code | What | Only these flows |
|---|---|---|
| `leaderboards` | Leaderboards, rankings, or showing results or work to other pupils (rules 5 and 8) | `school` |
| `pupil-messages` | Messages or written comments to pupils (rule 25) | any but `teacher_no_school` and `guest` |
| `device-jobs` | Sending jobs to connected devices (rule 27) | any but `guest` |
| `ai-marking` | Marking with AI (rules 6 and 34) | any; leave out `guest` if your app keeps guests' work away from AI |

Two apps that use the same code have the same function, so use one only for what it says.

**Never list these.** They are always on, have no switch, and must keep working when UMS doesn't answer: the notice that
answers may not be monitored, with its Childline link (rule 35); "Report a concern" (rule 21); the sign that a
parent can see progress, and the links to the privacy notices (rule 20); the notice guests see (rule 27); the label that
a computer made a mark (rule 34); the under-13 age check (rule 10); and clearing guests' work (rule 33). Sign-in, sign-out,
deleting in step with UMS, exports UMS asks for, and the site admin's own pages need no switch either.

## 2. Each release sends the list

```http
PUT <UMS>/v1/apps/functions
Authorization: Bearer <your app's client-credentials token, as for the changes feed (04-api.md)>
Content-Type: application/json

{ "release": "dba8222", "functions": [ …the whole list… ] }
```

`release` is the short commit id (up to 40 letters, digits, `.`, `_` or `-`). Send the **whole** list each time, 1 to 40 functions.

`200`:

```json
{ "app": "maths-ranger", "release": "dba8222",
  "listed": ["set-tests", "practice", "ai-marking"],
  "added": ["ai-marking"],
  "no_longer_listed": [] }
```

- `added`: new to UMS, and switched off for every flow.
- `no_longer_listed`: UMS had them, this list doesn't. They count as off from now on. UMS keeps their switches, so
  going back to the version before brings them back as they were.
- The same list twice changes nothing, so a release may try again.

| Status | `error` | Meaning |
|---|---|---|
| 400 | `bad_request` | Something in the list is wrong. `message` says which function and why. Nothing was saved |
| 400 | `flow_not_allowed` | `flows` names a flow that a design rule forbids for that code. Nothing was saved |
| 401 | `no_token`, `bad_token` | Get a new token from Keycloak |
| 403 | `app_token_required` | You sent a person's token |
| 403 | `unknown_client` | UMS doesn't know your Keycloak client (checklist A1, A2) |

**Anything but `200` stops the release.** Try up to 3 times when UMS can't be reached or answers 5xx, then stop, with the
version from before still running.

- Send the list from the **new** version's code, before that version takes over from the old one.
- If the release fails afterwards and the old version comes back, send the **old** version's list again.
- Each country has its own UMS, and the preview has its own. Send the list to the one that copy signs in with.

## 3. Your server reads the switches

The same request as for the sign-in flows, with no token:

```http
GET <UMS>/v1/installation?app=<app code>
```

```json
{ "app": "maths-ranger",
  "flows": { "guest": true, "pupil": false, "pupil_parent": false, "teacher": true, "school": true, "teacher_no_school": false },
  "functions": {
    "set-tests":  { "guest": false, "pupil": false, "pupil_parent": false, "school": true, "teacher_no_school": false },
    "practice":   { "guest": true,  "pupil": false, "pupil_parent": false, "school": true, "teacher_no_school": false },
    "ai-marking": { "guest": false, "pupil": false, "pupil_parent": false, "school": false, "teacher_no_school": false }
  } }
```

(Other fields are left out here.) Each `true` or `false` is the **final answer**: it already combines the switch for all
apps, the switch for yours, whether that flow is open in your app, and what the design rules forbid. This answer is
public, so it holds codes only, never names or descriptions.

A function is on for someone only when `functions[code][flow] === true`. Everything else is off: a code or flow that isn't
there, or any other value.

**Which flow is this person's?**

- Nobody signed in: `guest`.
- Signed in: the `flow` claim in the context token ([03-context-token.md](03-context-token.md)): `school`, `teacher_no_school`,
  `pupil` or `pupil_parent`. A token without it is from an older UMS: every function is off.

Never take the flow from the page.

### Time limits

| | Limit |
|---|---|
| Ask UMS | Every **10 seconds**, from your server, giving up on one request after **5 seconds**. Never slower than every 20 seconds |
| UMS answers | A changed switch works in your app within **30 seconds** |
| UMS doesn't answer | Keep the last switches for up to **10 minutes** after the last good answer. Then every function is off, also for people already signed in |
| UMS answers again | Use the new answer at once |

Keep the last answer in memory only, and count the 10 minutes from when it arrived, on a clock that can't be set back
(`performance.now()` in Node). An app that restarts while UMS doesn't answer has no switches, so everything is off until it does.

### What counts as no answer

- UMS can't be reached, or takes longer than 5 seconds
- any status but `200`, `404 unknown_app` included
- not JSON, or `app` isn't your app code
- no `functions` object (an older UMS)

`"functions": {}` **is** an answer: no function is on.

### Functions and flows differ when UMS doesn't answer

| | Sign-in flows (rule 37) | Functions (rule 38) |
|---|---|---|
| UMS doesn't answer | Nobody new gets in, at once. No last answer is used | The last switches stay for up to 10 minutes |
| People already signed in | Stay signed in | Can use what was on for up to 10 minutes, then nothing until UMS answers |
| UMS answers that it is off | That flow's people are signed out | The function is refused for that flow |

## 4. Refuse on the server

- Every page and every action of your server names its function from the list, or is marked as needing no switch.
- **A test goes through all of them and fails if one does neither**, or names a function that isn't in the list. Reviewers check every
  "needs no switch" mark.
- Your server refuses a function that is off, whatever the page showed: `403` `{ "error": "function_off", "details": { "function": "set-tests" } }`.
- Hide or grey out what is off, and tell the person in plain words: "This part of <app> isn't open yet." If it goes off while
  someone is using it, say so, and keep work already handed in.
- A switch only takes away. The school's own settings ([06-rules.md](06-rules.md) section 6a), the access rules, the `data` claim and
  `licensed` still apply on top. Leaderboards, for example, need this switch **and** the school's setting.

To stop a function at once when its switch can't (UMS is down), stop your app's own server. Stopping UMS isn't enough: your app
keeps the last switches for up to 10 minutes.

## 5. What the site admin sees

Site admin > **Functions** in UMS shows each app's own list, with a switch for each flow. Every switch starts off. A function
that two or more apps list also has an **All apps** row: off there is off in every app, and on only allows it. A function
no longer in the app's list can't be switched on. UMS records who changed what.

## 6. Tests every app needs

- [ ] The list has no double codes, and every page and action names a function in it or needs no switch.
- [ ] The release stops when UMS refuses the list or can't be reached, and the version from before keeps running.
- [ ] Off, missing code, missing flow, and a token without `flow`: refused by the **server** with `403 function_off`.
- [ ] On for `school` only: a guest and a home pupil are refused.
- [ ] A switch that changes in the fake UMS works within 30 seconds.
- [ ] UMS stops answering: still on at 9 minutes, off just after 10, and the person is still signed in. On again when UMS answers.
- [ ] Each kind of "no answer" above, and `"functions": {}`, which is an answer.
- [ ] The app starts while UMS doesn't answer: everything is off.
- [ ] The always-on protections work with every function off and with UMS not answering.

## 7. Order of release

UMS first. Then your app's release sends its list, and the site admin switches the functions on. Until then everything your app
lists is off, **also what people use today**. So on live, send the list before the version that obeys the switches takes over,
switch on what is in use, and only then let that version go live. Your app's own release steps need to allow that pause
the first time.
