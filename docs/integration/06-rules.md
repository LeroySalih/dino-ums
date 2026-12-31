# Rules: do and don't

These are Leroy's decisions. They apply to every app that uses UMS. Each has the reason,
so you can apply it to cases this page doesn't list.

## 1. Every app is zero personal data or under a school agreement

An app either holds **no personal data at all** (it never signs anyone in), or it works
**under the school's data agreement**: the school is the controller and mr-salih.org the
processor. There are no per-teacher plans. Only schools are billed.

One exception, where it is switched on and only for apps Leroy has ticked for it: **classes
without a school** (company design rule 25). A teacher with no school makes a class of made-up
names in UMS; mr-salih.org is the controller. See section 1a.

Leroy approves each app once, with its **purpose** and **data used**;
schools read those before switching it on.

- DO keep the data your app holds to what its "data used" entry says. If you need more, ask
  Leroy to update the entry first.
- DON'T accept people who didn't come through UMS.

### 1a. Classes without a school

Nobody has checked these teachers, and their pupils may be of any age. Check
`data === "no_school"` in the context token, on your server.

- DO link the teacher to `manage_url` (or `<UMS>/account/classes?app=<code>&return_to=<your page>`)
  to make a class, change a PIN, print the list, or add and remove pupils.
- DO show both teacher and pupils: "Work in this class is deleted 90 days after the class was last used."
- DO delete the work when the changes feed says so ([04-api.md](04-api.md)).
- DON'T let the teacher send pupils messages or written comments. Marks are fine.
- DON'T have a box for a pupil's real name or email anywhere, or store the made-up name.
- DON'T offer leaderboards, rankings or sharing.
- DO show the sign-in notice every time a pupil signs in, before they can type an answer: "Answers may not
  be monitored by humans. If you are worried or do not feel safe, talk to an adult you trust or contact
  Childline." Link Childline to https://www.childline.org.uk, and don't record who opens it (GDPR rule 35).
  The same goes for every pupil and guest, in any kind of class or none, while `show_monitoring_notice` in
  `GET /v1/installation` is true. If you can't read it, show the notice.
- DON'T count these pupils in any anonymous or combined totals, and never send their made-up name or any
  id to AI marking.
- DO show the message for `403 class_code_closed`: the teacher closed the class code.

## 2. Sign-up is UMS's; apps only sign in

Staff accounts come from a verified school's invitation in UMS (a teacher without a school makes
their own there, rule 1a). Pupils join a class in UMS
with the teacher's link or code, and the teacher lets each one in. A school's classes are made by its
school admins in UMS, not by teachers in your app.

- DO have one "Sign in" button (and optionally "Sign in with pupil card" and "Sign in with a class code").
- DON'T build sign-up, "create account", "join your class", "I have a code", password or
  account pages, buttons or links. Not even links to UMS's `/signup` or `/join`.
- DON'T ask anyone for a name, email, password, date of birth or class code.
- DON'T keep your own accounts, staff passwords, group codes, invitations or other sign-in
  methods (Google, Microsoft, DINO). They hold personal data outside any school agreement.

## 3. App access follows the school

Leroy approves the app; the **school admin** switches it on and chooses which classes it
covers; a pupil gets the apps of the classes they are in.

- DO read `licensed` on each class and honour it.
- DON'T offer a per-person app choice or a join step inside your app.

## 4. No shadow copies: UMS is the only source of people and rosters

- DO key your data on UMS ids only: `person_id` (`sub`), `group_id` (`grp`), school id, class id.
- DO read names, classes, rosters, roles and plans from UMS when you need them.
- DO hold UMS answers **in memory** for at most the context token's life (15 minutes).
- DON'T write people, names, emails, usernames, schools, classes, class names, class lists,
  memberships, roles or plans to your database, files or browser storage.
- Session rows (encrypted tokens and ids for the life of a session) are fine. Your app's
  own settings for a UMS class (e.g. a laser group for a class id) are fine: they are your
  data, keyed on the UMS id.

## 5. Names, logs and tokens

- Names are for staff screens of the same school only. Never shown to other pupils.
- A school's additional fields (house points, detentions) are about one pupil. Show each person only what UMS
  returns to them, and never a ranking or comparison unless the school's `rankings` or `leaderboards`
  setting is on.
- Logs carry ids and error codes only: never names, emails, usernames, PINs, temporary
  passwords, notice text or any token.
- Tokens stay on your server. Never in the browser, URLs or logs.
- Admin and AI-facing outputs (for example an MCP server or support screen) show people
  only as **id + first name + family initial** ("Sara A."). Never full names or emails.

## 6. Data agreement states

- `read_only`: one server-side check refuses every write for that school. Reads, opening
  and exports keep working.
- `none`: staff can set up; pupil features off.
- Missing `data` claim: treat as `active`.

## 6a. School settings: private by default

Read `GET /v1/me/school-settings` ([04-api.md](04-api.md)).

- DON'T show leaderboards, rankings or other pupils' work unless the school switched that on.
  Pupils in a school have no privacy switches of their own.
- DO say in your app's GDPR supplement whether it has leaderboards or rankings, and how pupils
  are named in them.
- DO show a parent only the items in `parents.sees` of the school the work belongs to: `scores` (tests handed in,
  with scores), `practice` (recent practice), `topics` (progress by topic), `working_out` (what the pupil writes or draws
  to work out an answer, in tests and in extra practice a teacher set, once handed in, never in practice the pupil chose), `written_answers` (the
  answers the pupil writes in Reading Ranger, in tests handed in) and `averages` (groups of 10 or more, average only). Each school chooses them (Leroy, 30 December
  2026). Working out, written answers and averages start off. A name that is missing is **off**. Check it on your server.
- DO show a parent nothing from a school whose `app_on` isn't `true` (your app is off there), whatever `parents.sees` says.
- DO keep a small sign on the pupil's screen, on every page and screen size, while `pupil_notice.parent_can_see_progress` or
  `parent_can_see_details` is true: "Your parent can see your progress", "Your parent can see some details about you", or
  "Your parent can see your progress and some details about you" (rule 20). No sign when both are false.
  While `parent_sees.working_out` or `parent_sees.written_answers` is true and your app keeps that work, the sign says so too, in the same words as the
  pupil notice (the last sentences of `parent_text`).
- DO tell a pupil, where they write their working out, that a parent can see it, while `pupil_notice.parent_sees.working_out` is
  true (Leroy, 30 December 2026). DO the same where they write an answer, while `written_answers` is true, in an app that shows parents written answers.

## 7. Guests and shared computers

Pupils may use apps **signed out**, but school computers are shared.

- DO let guests in only while Guest is on for your app (section 7a). UMS can't stop guests by itself.
- DON'T ask for Guest to be switched on before your app meets **every** condition of design rule 27:
  1. The guest line, in simple words: nothing is saved, and sign in before you start if you want to keep your work. If
     guests' work goes to AI, it also says that work may be sent to AI and is not kept.
  2. The notice that answers may not be monitored, with its Childline link, before a guest can type an answer (section 1a, rule 35).
  3. Guest work is cleared, as below (rule 33).
  4. If guests' work goes to AI, the AI settings are finished, and nothing that identifies the guest is sent.
  5. No account, name, email, tracking or database row about a guest, and no jobs to connected devices.
- DO keep guest work in the page, or in `sessionStorage` so that a refresh doesn't lose it. DON'T use `localStorage`,
  IndexedDB, cookies or caches for it. Non-personal settings (e.g. a theme or a bed size) may stay.
- DO clear guest work when the page is closed, and wipe anything left over when a new session starts, before showing anything:
  some browsers bring closed pages back. A refresh is not a new session.
- DON'T move guest work into an account, or offer to. When a guest signs in, wipe it (Leroy, 26 December 2026). An app with files may
  let a guest download theirs.
- DON'T keep a signed-in person's work in the browser at all, not even `sessionStorage` (rule 33). Save unfinished work on your
  server as they go. If the connection drops, say the latest work isn't saved yet and ask them to keep the page open.
- At sign-out, remove everything of that person from the browser.

## 7a. Sign-in flows: set only in UMS

The site admin chooses which sign-in flows each app has at Site admin > **Sign In Flows** in UMS, and nowhere
else (Leroy, 29 December 2026). Read your app's answer from
`GET /v1/installation?app=<app code>` (no token):

```json
{ "app": "maths-ranger",
  "flows": { "guest": false, "pupil": false, "pupil_parent": false, "teacher": false, "school": true, "teacher_no_school": false } }
```

| Flow | Who |
|---|---|
| `guest` | No account |
| `pupil` | A pupil who made their own account |
| `pupil_parent` | A child under 13 whose parent made the account, and that parent |
| `school` | Staff, pupils and parents of a school. Parents have no switch of their own: each school's parent access setting (section 6a) decides what they see |
| `teacher_no_school` | A teacher without a school, and the pupils in their classes |
| `teacher` | Only *joining* a school's class by link, code or pupil card. Those pupils then sign in with `school`. Ignore it if your app has no joining of its own |

- DO use these as the final answer: they already combine the switch for all apps with the one for yours.
- DON'T have switches for sign-in flows in your app, or admin pages that set them. You may show the answer,
  with a link to `/admin/sign-in-flows` in UMS.
- DO keep a flow shut that your app hasn't built, whatever UMS says.
- DO check on your server, not only on the page, and ask UMS again every 10 seconds, from your server. The same answer
  has the function switches ([08-functions.md](08-functions.md)), so one request does both.
- DO let **nobody new** in by any flow, guests included, when there is no answer: UMS can't be reached or is slow, any error,
  `404 unknown_app`, or a reply without `app` (an older UMS). Don't use the last answer you had (Leroy, 29 December 2026).
- DO keep people who are **already signed in** signed in while UMS doesn't answer (Leroy, 29 December 2026). If a context token runs out
  meanwhile, keep the session and renew when UMS answers; only a real refusal (a 403) ends it. A signed-in person's functions go
  off after 10 minutes without an answer ([08-functions.md](08-functions.md)).
- DO stop guest work, and end the sessions of a flow, with a short message, when UMS **answers** that it is off. UMS refuses those
  people at the next `POST /v1/context`; a context token you already have works until it expires.
- DO expect UMS to refuse a sign-up that comes from your app by a flow that is off: the person sees "<App> isn't open
  for sign-up yet" and gets no account (Leroy, 30 December 2026).
- DO still let a site admin (`is_platform_admin` in `GET /v1/me`) sign in to your admin pages when every flow is off.
- **Order of release:** UMS first, then the site admin ticks your app's flows, then your app's release that reads them.
  Every flow starts off, so the other way round locks everyone out.

## 7b. Functions: switched on and off only in UMS

Each function of your app, such as setting tests or AI marking, has a switch in UMS for each flow (design rule 38, 30 December
2026). [08-functions.md](08-functions.md) is the whole contract.

- DO build each function once, for a teacher in a checked school. Other flows use the same one, or have it switched off.
- DO send your list of functions with each release, and refuse on your server what is off (`403 function_off`).
- DON'T have release switches in your app. A switch only takes away: the school's settings and the access rules still apply.

## 8. Exports and deletion

UMS exports what UMS holds, and asks your app for its work when a teacher or school opens an export link.

- DO let pupils download their own work, keyed on UMS ids. It must work in `read_only`.
- DO answer UMS's request for a teacher's classes or a whole school
  ([04-api.md](04-api.md#your-apps-part-of-an-export)). DON'T offer those as a download in your app (GDPR rule 14).
- DO record each export in your audit log (who, what, ids only).
- DO provide admin commands that delete everything for a `person_id` and for a `group_id`,
  printing counts.
- DO poll UMS's changes feed (`GET /v1/apps/changes`, [04-api.md](04-api.md)) every
  hour (24 hours without it is an alert, design rule 15): archive people it says are `archived`, un-archive `restored`, and delete everything for
  `removed` (GDPR rule 13), everything for the class on `class_removed`, and everything for the school on `group_removed`. Keep pupil work no longer than 90 days after they leave, unless
  their school exported it.
- DO keep no longer than UMS does: activity 2 years, logs 6 years (ids only). A shorter period
  is fine if your app's GDPR supplement says so.
- DO show a **Report a concern** link on every page's footer or menu, to
  `https://ums.mr-salih.org/concern` (GDPR rule 21). It tells pupils to ask their school and
  everyone else to write to privacy@mr-salih.org.

## 9. Hosting

Each country has its own UMS, and **its data stays in that country** (design rules 9 and 36): UK schools' data is hosted in the UK, and
Saudi schools' data in Saudi Arabia.

- DO run a separate copy of your app for each country, with its own database, and connect it only to that country's UMS.
- DO keep that copy's database and files on servers in its country, and every backup too, also a supplier's copy and a test restore.
- DON'T copy data from one country's copy to the other's.
- In the UK, DON'T put a Cloudflare Tunnel or proxy in front of your app once it holds real data (design rule 9). In Saudi Arabia a tunnel is
  allowed, because the data stays hosted there.
- DON'T send personal data to services abroad (analytics, error trackers, AI, email providers) without Leroy's say-so. AI marking goes
  only through OpenRouter, with no name or id, under design rule 6.

## 10. Billing

- DO read plan and features from UMS (`entitlements?app=<code>`).
- DON'T add pricing, plans, trials, checkout or billing pages. Licences are arranged in UMS only.

## 11. Product text

- Button text: "Sign in" or "Sign in with your school account". Not "Sign in with DINO".
- Your app's text names no school and no other app.
