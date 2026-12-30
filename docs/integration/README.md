# Integrating an app with UMS

**Audience:** a coding agent (or a person) adding UMS sign-in to an mr-salih.org app,
such as DINO, the Materials Shop, Database Practice (`db-sim`) or Kerf.
**Source of truth:** the UMS code in `testbed/ums/src/` on `main`. Where this guide and an
older document (including `docs/design/`, or a notice or prompt given to your app before
this guide) disagree, this guide wins. If this guide and the code disagree, the code wins:
tell Leroy so the guide gets fixed.

UMS is the one place for people, schools, classes, sign-up and plans. Your app signs
people in through Keycloak, gets a short-lived **context token** from UMS, and keys its
own data on the UMS ids in that token. Your app stores no copies of UMS data.

## Read in this order

| # | File | What it gives you |
|---|---|---|
| 1 | [01-checklist.md](01-checklist.md) | The step-by-step list to do, in order. Start here. |
| 2 | [02-sign-in.md](02-sign-in.md) | The sign-in flow: Keycloak login, choosing a group, the context token, renewal, sign-out |
| 3 | [03-context-token.md](03-context-token.md) | Every claim in the context token, `caps`, and the `data` states |
| 4 | [04-api.md](04-api.md) | Every UMS endpoint an app may call, with example requests and answers |
| 5 | [05-errors.md](05-errors.md) | Every error code, what it means, and what to tell the person |
| 6 | [06-rules.md](06-rules.md) | Do and don't: data, sign-up, guests, names, logs, hosting |
| 7 | [07-testing.md](07-testing.md) | The fake UMS your tests need, the test list, and the testbed |
| 8 | [08-functions.md](08-functions.md) | Function switches: how your app sends its list of functions, and reads which are on |

## Fixed values

| Thing | Value |
|---|---|
| UMS (API and pages) | `https://ums.mr-salih.org` |
| Keycloak | `https://auth.mr-salih.org`, realm `mrsalih` |
| Keycloak issuer (Keycloak tokens) | `https://auth.mr-salih.org/realms/mrsalih` |
| Keycloak OIDC endpoints | `https://auth.mr-salih.org/realms/mrsalih/protocol/openid-connect/{auth,token,logout,certs}` |
| Context token issuer (`iss`) | `https://ums.mr-salih.org` |
| Context token keys | `https://ums.mr-salih.org/.well-known/jwks.json` |
| Context token life | 900 seconds (15 minutes) |
| Context token audience (`aud`) | your **app code**, e.g. `db-sim` |
| Where data lives | In the country of that UMS: the UK for UK schools, Saudi Arabia for Saudi schools. Your app's database, files and backups for those schools stay there too ([06-rules.md](06-rules.md) section 9). |

These are the addresses of the Saudi installation. Each country has its own UMS and Keycloak at its own addresses, so read them from
your settings (checklist B) and never write them into your code.

App codes in UMS today: `dino`, `material-shop` (the Materials Shop), `db-sim`, `kerf-sabre`.
Each app's Keycloak client id is normally the same as its app code.

## The ten rules (the short version of 06-rules.md)

1. **Sign in only.** Your app has one "Sign in" button. No sign-up, "create account", "join
   your class", password or account pages, buttons or links. UMS owns all of that.
2. **Key everything on `sub`** (the UMS `person_id`) and UMS ids for groups, schools and classes.
3. **No shadow copies.** Don't store names, emails, usernames, classes, rosters, roles or
   plans. Read them from UMS when needed; keep them in memory for at most 15 minutes.
4. **Access follows the school.** Leroy approves an app once; each school admin switches it
   on and chooses which classes it covers; pupils get the apps of the classes they are in.
   Your app has no per-person app choice and no join step.
5. **Honour the `data` claim.** `read_only` means your app must not write for that school.
6. **Honour `licensed` on classes.** A class with `licensed: false` is not covered by your app.
7. **Show sign-in notices**, then mark them seen.
8. **Map every UMS refusal to a clear message** ([05-errors.md](05-errors.md)).
9. **Guests keep nothing.** Pupils may use the app signed out. Their work goes when they close the page,
   and never moves into an account (shared school computers).
10. **Names never in logs, tokens never in logs or the browser.** Logs carry ids and error codes only.
