# Security basics (GDPR day 2)

Leroy, Dec 20 2026: GDPR design rules 17 (password and code security) and 24
(minimal admin and support access). Setting them up on a server: `deploy/README.md`,
"Security basics".

## Pwned Passwords (rule 17)

The Keycloak extension adds a password policy, `pwnedPasswords(N)`
(`testbed/keycloak/extension/.../PwnedPasswordPolicyProvider.java`). Keycloak refuses a new
or changed password that appears at least N times in Have I Been Pwned's Pwned Passwords:
at registration, reset, the account page, and admin API calls (so pupils who make an account
from a class link are checked too, and UMS's join page shows the refusal in plain words).
Pupil PINs are a separate credential and are not checked.

- k-anonymity: only the first 5 hex characters of the password's SHA-1 leave the server,
  with `Add-Padding`. No password, account or person is sent.
- If the service can't be reached (3 second limit), the password is allowed and Keycloak logs
  a warning, so an outage never stops anyone setting a password.
- Realm policy: `length(8) and notUsername and notEmail and pwnedPasswords(1)` (the testbed
  realm now matches the live one).

## Canaries (rule 17)

`src/canary.js`, planted by `scripts/plant-canaries.js`:

| Canary | Where | Trips when |
|---|---|---|
| Bait key | a row in `api_key`, which nothing reads; its hash in `revoked_key` | it is sent to any UMS API as a Bearer token or `x-api-key` |
| Decoy keys | in a file Leroy places (`--decoy "where"`); hash in `revoked_key` | the same |
| Bait login | an account with no Keycloak user and no school; its sub in `blocked_login` | any sign-in, token or admin call as it (it can only exist if someone made that Keycloak user or forged a token) |

A trip is refused, counted on the row, written to the audit log (`canary.tripped`, outcome
refused, with the label, what was asked for and the address it came from), logged as
`[ALERT] canary ...`, and sent by the alert sender to every channel set up (at most one alert an hour per
canary, tried again until one channel has taken it). Alerts hold no address (rule 26): Site admin > Installation lists the
canaries and their latest uses with it.
The breach dashboard (GDPR day 4) will watch `canary.tripped`.

This repository is public, so the table names are no secret: the canaries catch someone
using a copied database or file, not someone who has also read this page and the bait rows.

## Site admin sign-in (rule 24)

- Keycloak's sign-in flow has a **two-step sign-in** step after the password: a one-time code
  (authenticator app) for anyone who has set one up. Its config marks the token's `amr` with
  `otp` (Keycloak's AMR mapper on `ums-signup` and `claude-ums-mcp`).
- `make-platform-admin.js` asks a new or existing platform admin to set up a one-time code at
  the next sign-in, and warns when the login is also in a school.
- `UMS_BOOTSTRAP_ADMIN_EMAIL` and `UMS_BOOTSTRAP_ADMIN_PASSWORD` in `.env` (Leroy, 23 Dec 2026):
  a new installation's first site admin, made as UMS starts while there is no active one
  (`src/platformadmin.js`). The password works once; the first sign-in sets a new one and the
  one-time code. Refused for an unchecked address, a login in a school, or one that had site
  admin taken away. Ignored once there is a site admin.
- `UMS_ADMIN_TWO_STEP=on`: site admin pages need a web session whose sign-in used the code
  (`web_session.two_step`), and `/v1/admin` needs a token whose `amr` shows it.
- `UMS_ADMIN_SEPARATE_LOGIN=on`: a platform admin account that is also in a school is refused
  for admin work. Admin work uses its own login.
- Both start **off**: Leroy turns them on once his separate admin login has its code. Refusals
  are audited (`admin.auth`, reason `two_step_required` or `separate_admin_login`).

## GitHub (rule 17)

`.github/dependabot.yml` asks for weekly update PRs (npm, Maven, Docker, Actions). Secret
scanning, push protection and Dependabot alerts are repository settings, switched on by Leroy.
