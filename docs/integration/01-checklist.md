# Integration checklist

Do these in order. Each step says who does it. Tick them off in your own app's docs.

## A. Before you write code (Leroy, in UMS and Keycloak)

Your app cannot do these. Ask Leroy and wait for them.

- [ ] **A1. Keycloak client.** Keycloak admin console, realm `mrsalih`, Clients, Create client:
  - Client id: the app code (e.g. `db-sim`).
  - Client authentication: **on** (confidential client; the secret stays on your server).
  - Standard flow: on. Direct access grants: off. PKCE method: **S256**.
  - Service accounts: **on** (your server reads UMS's changes feed with its own token). On the UK server
    `deploy/uk/add-app.sh` does this.
  - Valid redirect URIs: your callback, e.g. `https://db-sim.mr-salih.org/auth/callback`.
  - Valid post-logout redirect URIs: e.g. `https://db-sim.mr-salih.org/*`.
  - Web origins: your app's origin.
  - The client secret goes into your app's server `.env`, never into git.
- [ ] **A2. UMS app entry.** UMS site admin, `https://ums.mr-salih.org/admin/apps`, **Add an app**
  (or the Claude connector's `add_app`): app code, name, Keycloak client id, the app's
  address, **purpose** and **data used** (schools read these before they switch the app on),
  and **approved**. UMS finds your app from the Keycloak client id (`azp`) in this table.
  Nothing goes in UMS's `.env` for a new app: the table wins over `UMS_APPS`, which is
  only for clients the table doesn't name.
- [ ] **A3. Switched on at a school.** The school admin switches the app on at
  `/school/<id>` (or Leroy uses the connector's `set_school_app`). Apps start **off** at every school.
- [ ] **A4. Sign-in flows.** UMS site admin, `/admin/sign-in-flows`: tick the flows your app has built, in its column.
  They all start **off**, and each also needs **All apps** on. Your app reads them ([06-rules.md](06-rules.md) section 7a).
- [ ] **A4b. Functions.** Once your app has sent its list (D6): UMS site admin, `/admin/functions`, switch on what is ready for each
  flow. They all start **off** ([08-functions.md](08-functions.md)).
- [ ] **A5. Classes (optional).** The school admin chooses which classes the app covers.
  Not chosen = every class is covered.

Until A1 to A4 are done, every sign-in through UMS is refused (`401 bad_token`,
`403 unknown_client`, `403 app_not_enabled` or `403 school_flow_off`).

## B. Your app's settings

Put these in your server's environment (names are suggestions; use your app's style):

```dotenv
UMS_URL=https://ums.mr-salih.org
KEYCLOAK_URL=https://auth.mr-salih.org
KEYCLOAK_REALM=mrsalih
KEYCLOAK_CLIENT_ID=<app code>
KEYCLOAK_CLIENT_SECRET=<from Leroy, never committed>
APP_CODE=<app code>              # the context token's aud must equal this
APP_BASE_URL=https://<app>.mr-salih.org
```

## C. Sign-in (your app) — see [02-sign-in.md](02-sign-in.md)

- [ ] **C1.** One "Sign in" button that starts an OIDC authorization-code + PKCE (S256)
  login at Keycloak, from your **server** (a backend-for-frontend). Tokens never reach the browser.
- [ ] **C2.** Optional second button "Sign in with pupil card": the same login with
  `pupil_login=pin&prompt=login` added to the authorize URL (Keycloak shows the school
  code + pupil ID + PIN form).
- [ ] **C3.** At the callback: exchange the code, check `state` and `nonce`, keep the Keycloak
  access and refresh tokens **server-side** (encrypted at rest if stored).
- [ ] **C4.** `GET /v1/me/groups` with the Keycloak access token. 0 groups → show the
  `no_school` message. 1 group → use it. More → show a group picker.
- [ ] **C5.** `POST /v1/context` with `{ "group_id": ... }` → context token + `notices`.
- [ ] **C6.** Verify the context token: RS256, header `typ: at+jwt`, `iss` = UMS URL,
  `aud` = your app code, `exp`, `nbf`, keys from UMS's JWKS.
- [ ] **C7.** Show `notices` once (a dialog), then `POST /v1/me/notices/seen` with their ids.
- [ ] **C7b.** Home accounts: at sign-in, when `GET /v1/me` says `legal.needs_acceptance`, send the person to
  `legal.accept_url` with `?app=&return_to=`, or ask them yourself ([04-api.md](04-api.md))
- [ ] **C7a.** Pupils: when `pupil_notice.needs_showing`, show the pupil privacy notice first
  (send them to `pupil_notice.show_url` with `?return_to=`, or show it and post
  `/v1/me/pupil-notice/seen`), and link "How we look after your data" to `/legal/pupils`
  ([02-sign-in.md](02-sign-in.md#the-pupil-privacy-notice)).
- [ ] **C8.** Before the context token expires (15 min): refresh the Keycloak token, then
  `POST /v1/context` again. A 401 from Keycloak = signed out. A 403 from UMS = signed out
  **with the matching message** from [05-errors.md](05-errors.md).
- [ ] **C8a.** Sign people out after 2 hours without use: end your own session on the server, refresh
  tokens only on a person's request (never on a timer), never ask for `offline_access`
  ([02-sign-in.md](02-sign-in.md#signed-out-after-2-hours-without-use)).
- [ ] **C9.** Sign-out: drop your session, then send the browser to Keycloak's logout
  (`id_token_hint`, `post_logout_redirect_uri`) so the Keycloak session ends too.
  On a shared computer nothing of the person may stay in the browser.

## D. Using the token (your app) — see [03-context-token.md](03-context-token.md)

- [ ] **D1.** Your data's owner key is `sub` (person_id). School/tenant key is `grp` (group_id)
  plus school and class ids from `caps` or `/v1/me/classes`.
- [ ] **D2.** Permissions from `caps`: one capacity at a time, never merged.
- [ ] **D3.** `data` claim: `active`/`pilot` = normal; `none` = staff may set up, hide pupil
  features; `read_only` = refuse every write server-side, show the read-only banner, keep
  reading and exporting working. Missing or unknown = treat as `active`.
- [ ] **D4.** Classes: read `GET /v1/me/classes`; leave out classes with `licensed: false`
  and refuse new work in them (`403 class_not_covered` in your own API). `true` and `null` = covered.
- [ ] **D5.** Plan and limits: `GET /v1/groups/{grp}/entitlements?app=<app code>`; refetch
  when `ent` changes. No billing, trial or pricing code in your app.

- [ ] **D6.** Functions: keep one list in your code, send it with each release (`PUT /v1/apps/functions`), ask UMS every 10 seconds
  which are on for the person's `flow`, and refuse the rest on your server ([08-functions.md](08-functions.md)).
- [ ] **D7.** Parents (only if your app has a parent view): children from `GET /v1/me/children`, and for each school with
  `app_on` true only the items in `parents.sees`. While a parent can see something, the pupil's screen keeps the sign ([06-rules.md](06-rules.md) section 6a).

## E. Teacher tools (only if teachers manage classes in your app) — see [04-api.md](04-api.md)

- [ ] **E1.** Show each class with its join code and link from `/v1/me/classes`. Only school admins
  make classes, on their school's page in UMS: show teachers no "make a class" button.
- [ ] **E2.** Waiting pupils: `GET /v1/classes/{id}/join-requests`, then approve or reject.
- [ ] **E3.** Roster for staff screens: `GET /v1/classes/{id}/members`. Drop `email` and
  `username` on arrival; never store or log names.
- [ ] **E4.** Pupil password reset: `POST /v1/persons/{id}/password`; PIN reset:
  `POST /v1/persons/{id}/pin`. Show the result once; never store or log it.
- [ ] **E5.** Anything UMS has no API for (rename a class, remove a pupil): send teachers to
  their school admin. Don't build it in your app.

## F. Data you own (your app) — see [06-rules.md](06-rules.md)

- [ ] **F1.** A pupil's download of their own work. It must work in `read_only` too. Audit each export (ids only).
- [ ] **F1b.** Teachers' and schools' exports: answer UMS's signed request
  ([04-api.md](04-api.md#your-apps-part-of-an-export)) and never offer a direct download (design rule 14). Then ask Leroy to
  set your export address at Site admin > Apps.
- [ ] **F2.** Deletion: an admin command that deletes everything for a UMS `person_id`, and
  for a UMS `group_id`, printing counts.
- [ ] **F2b.** Changes feed: a scheduled job (every hour) that reads `GET /v1/apps/changes`
  with your app's client-credentials token, archives `archived` people, restores `restored`
  ones, runs F2 for `removed` ones, and F2 for the whole `group_id` on `group_removed`. Store `next_after`. Test it against the fake UMS.
- [ ] **F2c.** Retention: delete your own activity older than 2 years and logs older than
  6 years, and pupil work 90 days after the feed archived them (unless their school exported it), but
  keep it while the reason is `home_paused` ([04-api.md](04-api.md)).
- [ ] **F2d.** A **Report a concern** link on every page to `https://ums.mr-salih.org/concern`.
- [ ] **F3.** Guests: every condition in [06-rules.md](06-rules.md) section 7 before Guest is switched on. Their work goes when the
  page closes, is wiped when a new session starts, and never moves into an account.
- [ ] **F3b.** Signed-in people: no work in the browser's storage at all. Unfinished work is saved on your server.

## G. Tests and hand-back — see [07-testing.md](07-testing.md)

- [ ] **G1.** Tests against a fake UMS for every item in the test list.
- [ ] **G2.** Remove any old sign-in path (DINO sign-in, own accounts) once UMS sign-in works live.
- [ ] **G3.** Tell Leroy what you did, with ids and counts only.
