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
- DON'T show parents anything from a school with parent access off, or averages unless they are
  on (groups of 10 or more, average only).

## 7. Guests and shared computers

Pupils may use apps **signed out**, but school computers are shared.

- DO let guests in only while Guest is on for your app (section 7a). UMS can't stop guests by itself.
- DO let a guest open a file to start, and download a file to save. Say: "Nothing is saved on
  this computer. Download your work before you close the page." Warn before leaving with
  unsaved work.
- DON'T write guest work to `localStorage`, `sessionStorage`, IndexedDB, cookies or caches.
  Non-personal settings (e.g. a theme or a bed size) may stay.
- At sign-out, remove everything of that person from the browser, offering a download first
  for anything that never reached your server.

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
| `school` | Staff, pupils and parents of a school |
| `teacher_no_school` | A teacher without a school, and the pupils in their classes |
| `teacher` | Only *joining* a school's class by link, code or pupil card. Those pupils then sign in with `school`. Ignore it if your app has no joining of its own |

- DO use these as the final answer: they already combine the switch for all apps with the one for yours.
- DON'T have switches for sign-in flows in your app, or admin pages that set them. You may show the answer,
  with a link to `/admin/sign-in-flows` in UMS.
- DO keep a flow shut that your app hasn't built, whatever UMS says.
- DO check on your server, not only on the page, and ask UMS again every 10 to 60 seconds, from your server.
- DO treat no answer as **every flow off**: UMS can't be reached or is slow, any error, `404 unknown_app`, or a reply
  without `app` (an older UMS). Don't use the last answer you had (Leroy, 29 December 2026).
- DO stop guest work, and end the sessions of a flow, with a short message, when it goes off. UMS refuses those
  people at the next `POST /v1/context`; a context token you already have works until it expires.
- DO expect UMS to refuse a sign-up that comes from your app by a flow that is off: the person sees "<App> isn't open
  for sign-up yet" and gets no account (Leroy, 30 December 2026).
- DO still let a site admin (`is_platform_admin` in `GET /v1/me`) sign in to your admin pages when every flow is off.
- **Order of release:** UMS first, then the site admin ticks your app's flows, then your app's release that reads them.
  Every flow starts off, so the other way round locks everyone out.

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

The rule is that data is **hosted in Saudi Arabia**.

- DO keep your database, files and backups on servers in Saudi Arabia.
- A proxy or tunnel in front (e.g. Cloudflare Tunnel) is fine; the data stays hosted in Saudi Arabia.
- DON'T send personal data to services outside Saudi Arabia (analytics, error trackers,
  AI APIs, email providers) without Leroy's say-so.

## 10. Billing

- DO read plan and features from UMS (`entitlements?app=<code>`).
- DON'T add pricing, plans, trials, checkout or billing pages. Licences are arranged in UMS only.

## 11. Product text

- Button text: "Sign in" or "Sign in with your school account". Not "Sign in with DINO".
- Your app's text names no school and no other app.
