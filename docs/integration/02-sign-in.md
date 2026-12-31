# Sign-in flow

Two tokens are involved. Keep both on your server.

| Token | Issued by | Proves | Used for |
|---|---|---|---|
| Keycloak access token (+ refresh token, id token) | Keycloak | who signed in (an **account**, no school yet) | `GET /v1/me*`, `POST /v1/context`, `POST /v1/classes/join`, notices |
| UMS **context token** | UMS | one **person** in one **group**, with capacities | everything else, and your app's own permission checks |

```
Browser ──"Sign in"──> App server ──302──> Keycloak /auth (code + PKCE S256)
Keycloak ──302 ?code──> App server /callback ──POST /token──> Keycloak
App server ──GET /v1/me/groups (Keycloak token)──> UMS
App server ──POST /v1/context {group_id} (Keycloak token)──> UMS
UMS ──{ context_token, expires_in: 900, notices }──> App server
App server: verify context token, start the app's own session (cookie)
```

## 1. Start the login

```
GET https://auth.mr-salih.org/realms/mrsalih/protocol/openid-connect/auth
  ?client_id=<app code>
  &response_type=code
  &scope=openid
  &redirect_uri=https://<app>/auth/callback
  &state=<random>
  &nonce=<random>
  &code_challenge_method=S256
  &code_challenge=<base64url(sha256(verifier))>
```

Pupil card sign-in (school code + pupil ID + PIN): add `&pupil_login=pin&prompt=login`.
A class without a school (class code + made-up name + PIN): add `&pupil_login=class&prompt=login`.
Keep `state`, `nonce` and the PKCE verifier in your server session.

There is no sign-up link on your side. Keycloak's own page has "Forgot password"; that is
all the account help a person gets from your app.

## 2. The callback

```http
POST https://auth.mr-salih.org/realms/mrsalih/protocol/openid-connect/token
Content-Type: application/x-www-form-urlencoded

grant_type=authorization_code&code=<code>&redirect_uri=<same as above>
&client_id=<app code>&client_secret=<secret>&code_verifier=<verifier>
```

Check `state` matches, and the id token's `nonce` matches. Keep `access_token`,
`refresh_token` and `id_token` on the server (encrypted if you store them).

## 3. Choose the group

```http
GET https://ums.mr-salih.org/v1/me/groups
Authorization: Bearer <Keycloak access token>
```

```json
{
  "groups": [
    {
      "group_id": "5eed0000-0000-4000-8000-000000000001",
      "name": "Westfield High",
      "kind": "school",
      "person_id": "5eed0000-0000-4000-8000-00000000a001",
      "schools": [
        { "id": "5eed0000-0000-4000-8000-000000000101", "name": "Westfield High", "short_code": "westfield",
          "rollout": "school_wide", "pilot_until": null, "apps": ["db-sim", "dino"] }
      ],
      "caps": [ { "r": "teacher", "school": "5eed0000-0000-4000-8000-000000000101", "classes": ["…"] } ],
      "data_state": "active",
      "read_only_until": null
    }
  ]
}
```

- Only groups with a verified (or pilot) school are listed, and, for an app ticked for it, a teacher's
  own classes without a school: `kind` and `data_state` `"no_school"`, `schools: []`, caps with `school: null`.
- `schools[].apps` = apps switched on at that school. If your app code is missing, the
  person will get `403 app_not_enabled` for that group.
- 0 groups → show the `no_school` message. 1 → use it. More → a picker (show `name`).
- `403 signup_required` here means the Keycloak login exists but the UMS account was
  never finished. Show the message from [05-errors.md](05-errors.md). Don't link to sign-up.

## 4. Get the context token

```http
POST https://ums.mr-salih.org/v1/context
Authorization: Bearer <Keycloak access token>
Content-Type: application/json

{ "group_id": "5eed0000-0000-4000-8000-000000000001" }
```

`group_id` may be left out when the account is in exactly one group (otherwise `409 group_required`).

```json
{
  "context_token": "eyJhbGciOiJSUzI1NiIsInR5cCI6ImF0K2p3dCIs…",
  "token_type": "Bearer",
  "expires_in": 900,
  "notices": [
    { "id": "…uuid…", "kind": "password_reset", "created_at": "2026-12-05T09:00:00Z",
      "text": "Your teacher (Tom Q.) reset your password on 2026-12-05. If you didn't ask for this, tell your teacher." }
  ]
}
```

UMS checks, in this order, and refuses with the code shown:
the app is a known client (`unknown_client`), the account exists and is active
(`signup_required`, `account_not_active`), the app may receive people
(`app_holds_no_personal_data`), the account is in a verified school group (`no_school`,
`not_in_group`, `group_required`) whose school is not archived (`school_archived`), the school's data is not deleted (`school_data_expired`),
pupils and parents only when the school has an agreement (`school_agreement_required`),
the school switched the app on (`app_not_enabled`), and the account may use the app
(`app_access_pending`, `app_access_revoked`).

Each successful call records a login event in UMS. You don't need to report logins.

## 5. Verify the context token

Use a JOSE library (e.g. `jose` in Node, `PyJWT` + `cryptography` in Python):

```js
import { createRemoteJWKSet, jwtVerify } from "jose";
const jwks = createRemoteJWKSet(new URL("https://ums.mr-salih.org/.well-known/jwks.json"));
const { payload } = await jwtVerify(contextToken, jwks, {
  issuer: "https://ums.mr-salih.org",
  audience: process.env.APP_CODE,   // e.g. "db-sim"
  typ: "at+jwt",
  algorithms: ["RS256"],
});
// payload.sub = person_id, payload.grp = group_id, payload.caps, payload.data, payload.ent
```

Claims are described in [03-context-token.md](03-context-token.md).

## 6. Notices

Show each notice's `text` once after sign-in (a dialog the person closes), then:

```http
POST https://ums.mr-salih.org/v1/me/notices/seen
Authorization: Bearer <Keycloak access token>
Content-Type: application/json

{ "ids": ["…uuid…"] }
```

Answer: `{ "marked": 1 }`. `GET /v1/me/notices` lists unseen ones. Never log notice text.

### The pupil privacy notice

For pupils, the `POST /v1/context` answer (and `GET /v1/me`) also has `pupil_notice`
(GDPR design rules 1 and 20). It is missing for staff (`GET /v1/me` says `"applies": false`).

```json
"pupil_notice": {
  "applies": true, "key_stage": "ks2", "version": "2026-12-22-draft+apps.2026-12-20-draft",
  "title": "How we look after your data",
  "url": "https://ums.mr-salih.org/legal/pupils/ks2", "sheet_url": "https://ums.mr-salih.org/legal/pupils/ks2/sheet",
  "parent_can_see": false, "parent_can_see_progress": false, "parent_can_see_details": false,
  "parent_sees": { "scores": false, "practice": false, "topics": false, "working_out": false, "written_answers": false, "averages": false },
  "parent_text": "No parent or carer can see your work yet. If your school links one, we will tell you.",
  "needs_showing": true, "seen_at": null,
  "show_url": "https://ums.mr-salih.org/pupil-notice/<token>"
}
```

`key_stage` is `ks2`, `ks3-5` or, for a pupil in a class without a school, `no-school`. Send back the one you got.

The sign that stays on the pupil's screen follows `parent_can_see_progress` and `parent_can_see_details`, not
`parent_can_see` ([06-rules.md](06-rules.md) section 6a). `parent_sees` says which items a parent can see now, at any of the
pupil's schools. They count a parent only while they can sign in, and are as fresh as your last `GET /v1/me` or `POST /v1/context`.

**UMS can't show this by itself**: a pupil who signs in to your app goes from Keycloak straight to you. So
when `needs_showing` is true, show the notice before the pupil starts. The easy way is to redirect the browser to
`<show_url>?return_to=<a URL under your return URLs>` (URL-encoded) straight after sign-in.
`show_url` (added Dec 29 2026) is there only while `needs_showing` is true, is for this pupil and your app, works for
10 minutes and needs no second sign-in, so it also works for a pupil with a card or a class code. Don't store or log it.
Don't use `/account/pupil-notice` for this: it asks for a password again, which pupils with a card don't have.
UMS shows the right version, says whether a parent or carer can see their progress or details the
school keeps (it is shown again when that changes), and
sends the pupil back after "I've read it". Or show it yourself: `parent_text` at the top and
a link to `url`, then

```http
POST https://ums.mr-salih.org/v1/me/pupil-notice/seen
Authorization: Bearer <Keycloak access token>
Content-Type: application/json

{ "key_stage": "ks2", "version": "<version>", "parent_can_see": false }
```

with the values you showed (`409 not_current_version` if the notice changed; show it again).
It comes back when the notice changes or a parent or carer starts or stops seeing the pupil's
progress. Link "How we look after your data" to `/legal/pupils` in your app's menu or footer.

## 7. Renewal

The context token lives 15 minutes. Before it expires (or on the next request after):

1. Refresh the Keycloak token (`grant_type=refresh_token`). If Keycloak refuses, the person is signed out.
2. `POST /v1/context` again with the same `group_id`.
3. If UMS answers 403, end the session and show the matching message (not just "signed out").
4. If `ent` changed, refetch entitlements. Re-read `/v1/me/classes` (classes and `licensed` may have changed).

Removed memberships, classes and app switch-offs take effect at the next renewal (at most 15 minutes).

Switching group = `POST /v1/context` with the other `group_id`. No new Keycloak login.

### Signed out after 2 hours without use

People are signed out after 2 hours without using the app (Leroy, 28-12-2026). There are two sessions:

| Session | Kept by | Ends |
|---|---|---|
| Your app's (your cookie) | your server | when your app ends it |
| The shared sign-in (Keycloak) | Keycloak | 2 hours after the last sign-in or token refresh by any app in that browser, and 10 hours after sign-in at most |

A token refresh counts as use, and Keycloak can't tell whether a person or a timer asked for it. So your app must:

1. **End its own session** 2 hours after the person's last request. Check it on the server, on every
   request, for every kind of session (also one still choosing a group). A cookie `Max-Age` alone is not enough.
2. **Renew only when the person does something.** No timer, polling, open socket or server job may refresh the
   Keycloak token or move your 2 hours on. If a page polls, leave those requests out of both.
3. **Treat a refused refresh as signed out**: delete your session and show the sign-in button.
4. **Never ask for the `offline_access` scope.** Its tokens skip this limit.
5. **Clear the person's work and name from a page left open** when the 2 hours are up, not only at the next click.

After your 2 hours, "Sign in" can let the person in without a password if they used another app
in the same browser in the last 2 hours. That is expected: they are still signed in there. Sign out
(below) ends both. UMS's own pages follow the same 2 hours, end 8 hours after sign-in at most, and always ask for the password.

## 8. Sign-out

1. Delete your server session and anything you hold for the person.
2. Clear anything of the person's from the browser (`localStorage`, IndexedDB, caches),
   offering a download first for unsaved work.
3. Redirect to Keycloak's logout so the Keycloak session ends:

```
GET https://auth.mr-salih.org/realms/mrsalih/protocol/openid-connect/logout
  ?id_token_hint=<id token>
  &post_logout_redirect_uri=https://<app>/
```

Without step 3, the next person on a shared school computer is signed straight back in as the last one.
