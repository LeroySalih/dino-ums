# Testing

## A fake UMS for your tests

Don't test against live UMS (it holds real schools). Build a small fake UMS in your own
test code that:

1. Has an RSA key pair and serves its public key at `/.well-known/jwks.json`.
2. Accepts any `Authorization: Bearer` value as a Keycloak token (or fake Keycloak with a
   second key pair and its own JWKS).
3. Answers `GET /v1/me/groups`, `POST /v1/context`, `GET /v1/me/classes`,
   `GET /v1/installation?app=`, `PUT /v1/apps/functions`, `GET /v1/me/notices`, `POST /v1/me/notices/seen`, `GET /v1/groups/{grp}/entitlements`
   and any teacher endpoints you use, with the shapes in [04-api.md](04-api.md).
4. Signs context tokens like UMS: RS256, header `typ: at+jwt`, `iss` = the fake's URL,
   `aud` = your app code, `exp` = now + 900, the claims in [03-context-token.md](03-context-token.md).
5. Can be told, per test, to answer with any error in [05-errors.md](05-errors.md), any
   `data` value, any `notices`, and classes with `licensed` `true`, `false` and `null`.

Use made-up ids and names only (for example ids starting `5eed0000-`, names like
"Sara Example"). No real people in fixtures.

Node example for signing:

```js
import { generateKeyPair, exportJWK, SignJWT } from "jose";
const { publicKey, privateKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "test", alg: "RS256", use: "sig" };
const token = await new SignJWT({ acct: "5eed…c001", grp: "5eed…0001", caps: [], ent: new Date().toISOString(), data: "active" })
  .setProtectedHeader({ alg: "RS256", typ: "at+jwt", kid: "test" })
  .setIssuer(fakeUmsUrl).setAudience("db-sim").setSubject("5eed…a001")
  .setIssuedAt().setExpirationTime("15m").sign(privateKey);
```

## Tests every app needs

- [ ] Sign-in end to end with one group, and with several (picker shown).
- [ ] Context token rejected when `aud`, `iss`, `typ` or signature is wrong, or it has expired.
- [ ] Each refusal code in [05-errors.md](05-errors.md) shows its message; `signup_required` shows no sign-up link.
- [ ] Renewal: a 403 at renewal ends the session with the matching message; a 401 from Keycloak signs out.
- [ ] 2 hours without use: the session is over on the server, use keeps it going, and polling or timers don't.
- [ ] `data` = `active`, `pilot`, `none`, `read_only`, and missing: writes refused only in
  `read_only` (`403 school_read_only`), exports still work there, pupil features hidden in `none`.
- [ ] `notices` shown once, then `seen` called with their ids.
- [ ] Classes with `licensed` `true`, `false` and `null`; new work in a `false` class refused (`403 class_not_covered`).
- [ ] Guests: nothing in `localStorage`, IndexedDB or cookies; work gone after the page closes, wiped when a new session starts, and
  not moved into an account at sign-in. The guest line and the monitoring notice show before a guest can type an answer.
- [ ] Signed in: no work in any browser storage.
- [ ] Flows: UMS stops answering, so nobody new gets in, guests included, and people already signed in stay. UMS answers "off": that
  flow's people are signed out.
- [ ] Functions: the list in [08-functions.md](08-functions.md) section 6.
- [ ] Parents: another pupil's id refused; each item in `parents.sees` off, missing, and at the other of a pupil's two schools;
  nothing from the school where your app is off (`app_on` false or missing), and nothing deleted when a school switches it off; the sign on
  the pupil's screen comes and goes with the two flags.
- [ ] Sign-out clears the person's browser data and redirects to Keycloak's logout.
- [ ] No names, emails or tokens in logs (capture logs during a sign-in test and search them).
- [ ] No table, file or browser store holds names, classes, rosters or roles.
- [ ] Exports: each scope (pupil, teacher, school admin) returns only what it should.
- [ ] Deletion commands remove everything for a `person_id` and a `group_id`.

## The UMS testbed (for a full run)

`testbed/` in this repo runs Keycloak + UMS + a stand-in app (`dino-lite`) with Docker
Compose and made-up data. See [`testbed/README.md`](../../testbed/README.md). It's useful
to see the real sign-in pages and the real answers. The stand-in app is a test harness:
it has a "Join your class" link and a sign-up link that real apps must **not** copy (rule 2
in [06-rules.md](06-rules.md)).

## The test school on live UMS

For a manual check against the real sign-in pages, live UMS has a test school,
**BISAK (Test)** (code `bisak-test`). It has the same classes, class sizes, roles, apps and
licensed classes as a real school, but every person in it is made up (no email, a
`bisak-test.<id>` username and password). Ask Leroy for a few of its logins; never put them in
a repository. Its classes and people can change when it is re-synced, so don't build
automated tests on its ids. How it is made: [runbooks/test-school.md](../runbooks/test-school.md).

## Going live

1. Leroy finishes checklist section A for your app.
2. Sign in on the live app as a test staff account Leroy provides; check `aud`, `data` and
   your classes. Show Leroy ids and counts only.
3. Remove old sign-in paths once UMS sign-in is tested live.
