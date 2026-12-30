# UMS testbed

A small, runnable stand-in for the UMS design, so we can try **signing in
through Keycloak + UMS** and **moving DINO-shaped data into UMS** without
touching DINO (planner-004) or Kerf. Nothing here reads from or writes to the
real DINO.

| Service | URL | What it is |
|---|---|---|
| `dino-lite` | http://localhost:3000 | A stand-in for DINO. Signs in through Keycloak, gets a context token from UMS, and checks that the person id matches its own (fake) DINO data. Teachers can see rosters, add PIN pupils and reset PINs. |
| `ums` | http://localhost:4000 | The UMS service: the design's tables, `/v1/me/groups`, `/v1/context` (context tokens), rosters, PIN pupils, plus the import and compare scripts. |
| `keycloak` | http://localhost:8080 | Keycloak 26.8.2, realm `mrsalih`, with our extension (below). Admin console: `admin` / `admin`. |
| `ums-mcp` | http://localhost:4100/mcp | The admin connector for Claude (MCP), over UMS's `/v1/admin` API. See [`ums-mcp/README.md`](ums-mcp/README.md). |
| `mailpit` | http://localhost:8025 | Catches every email Keycloak and UMS send (sign-up checks, invitations). |
| `postgres` | localhost:5433 | Databases `keycloak`, `ums`, and `dino` (fake DINO data). |

## Run it

Needs Docker. From this folder:

```sh
docker compose up -d --build          # first build takes a few minutes (Maven + Keycloak)
docker compose exec ums npm run import:dino -- --activate-guardians
docker compose exec ums npm run seed:extra
open http://localhost:3000
```

If `quay.io` is blocked, build Keycloak from Docker Hub's copy:
`docker compose build --build-arg KEYCLOAK_IMAGE=keycloak/keycloak:26.8.2 keycloak`.

Start again from nothing: `docker compose down -v` (drops all three databases).

## Test logins

Every DINO user keeps their DINO password, **`Dino-test-1`**.

| Who | Login | Shows |
|---|---|---|
| Leroy Salih (teacher + admin, platform admin) | `leroy@westfield.test` | DINO's bcrypt hash checked by Keycloak, then re-hashed on first sign-in |
| Noor Haddad (teacher; mother of Sara and Ali) | `noor.haddad@westfield.test` | Group picker (Westfield and Al Noor); teacher and guardian kept as separate capacities |
| Omar Khalid (legacy `is_teacher` flag only) | `omar.khalid@westfield.test` | `must_change_password` becomes Keycloak's "update password" step |
| James Carter (teacher who also had DINO's pupil role) | `james.carter@westfield.test` | The pupil role is dropped |
| Priya Nair (technician) | `priya.nair@westfield.test` | Technician membership, no classes |
| Pupils with email | e.g. `ali.haddad@pupils.westfield.test`, `maya.rahman@pupils.westfield.test` | Pupil classes |
| Leavers (inactive in DINO) | `rania.jaber@pupils.westfield.test` | Cannot sign in |
| Pupils with no email in DINO (Yousef, Lina, Adam) | **Pupil card sign-in**: school `westfield`, pupil ID + PIN from `ums/out/pupil-pin-cards-*.csv` | PIN login |
| Parents (from `father_email` / `mother_email`) | e.g. `khalid.haddad@parents.test`, password `Parent-test-1` | Their children only |
| Al Noor school admin, teacher (UMS only) | `huda.admin@alnoor.test`, `omar.jeddah@alnoor.test`, password `Ums-test-1` | A group with two schools |
| Al Noor PIN pupils | school `alnoor-riyadh`, IDs `ro01`, `jh02`, `mz03`, PINs in `ums/out/alnoor-pin-cards.csv` | PIN pupils made through the UMS API |

Parent logins exist only because the import ran with `--activate-guardians`.
Without it, parents become **unsent invitations**, as the design proposes
(open question 8).

## Sign-up

Every way in starts off: sign in to http://localhost:4000/admin/sign-in-flows as a site admin and
switch on Teacher and School (and the others you want to try), for all apps and for DINO, first.

DINO-lite's home page links to UMS's teacher sign-up (**Create a teacher
account**) and to **Join your class** for pupils with a code
([design](../docs/design/08-sign-up.md)). Keycloak emails teachers a link to
confirm the address; open it from Mailpit (http://localhost:8025). In
UMS a school admin makes a class and invites its teacher (`/school/<id>`); the teacher sees
its join code and link in DINO-lite; a pupil opens
the link, makes a username (or email) account, and waits until the teacher
lets them in from the class roster. Run `npm run seed:extra` first so UMS may
send people back to DINO-lite.

```sh
node e2e/signup.cjs [screenshot dir]   # teacher sign-up, class, pupil join link, approval, sign in, invitation
```

## Testing migrations

The fake DINO database (`dino-lite/db/`) copies DINO's identity tables with
their quirks: text `user_id`s, `group_membership` with no role, the legacy
`is_teacher` flag, roles in `user_roles` (none = pupil), parent emails on
`profiles`, teachers in `timetable_slot_groups`, `must_change_password`,
`active`. The seed is one school, 5 staff, 20 pupils (2 leavers, 3 with no
email), 6 classes (one from last year, archived) and 7 parent emails.

```sh
docker compose exec ums npm run import:dino -- --dry-run   # everything in a transaction, rolled back; Keycloak untouched
docker compose exec ums npm run import:dino                # import; re-runnable
docker compose exec ums npm run compare:dino               # phase-2 "shadow" check: lists every difference, exit 1 if any
```

What the import does is in `ums/scripts/import-dino.js`, following
`docs/design/04-migration-from-dino.md`:

- `person.id` = DINO `user_id`; `class.code` = DINO `group_id`.
- One group + one verified school (`westfield`) on the paid plan.
- Passwords: DINO's bcrypt hashes go into Keycloak as-is. Keycloak checks
  them with the extension and re-hashes with its own algorithm on first
  sign-in. No one needs a new password.
- No email: a Keycloak user `westfield.<pupil id>` with a PIN; the cards
  are written to `ums/out/`.
- Roles follow DINO's `effectiveRoles`. `admin` = `school_admin` + group
  admin. A staff member's `pupil` role is dropped.
- Class places come from `group_membership` (pupil or teacher by role) and
  `timetable_slot_groups` (teachers only; a timetabled technician is
  skipped with a warning).
- Leavers: person `left`, Keycloak user disabled, class places `left`.
  `delete_after` is **not** set, pending open question 5.
- Sign-in history becomes `login` activity events.
- Re-running updates names, emails, status, roles and class places, ends
  places DINO no longer has, and never resets a password or PIN.

To try a change, edit the fake DINO data and run the import and compare
again, for example:

```sh
docker compose exec postgres psql -U postgres -d dino \
  -c "delete from group_membership where group_id='25-7A-DT' and user_id=(select user_id from profiles where first_name='Zaid')"
docker compose exec ums npm run compare:dino   # shows the difference
docker compose exec ums npm run import:dino
docker compose exec ums npm run compare:dino   # no differences
```

To regenerate the seed: `cd dino-lite && npm run seed:generate`.

UMS's own schema changes are numbered files in `ums/migrations/`, applied in
order on start (and by `npm run migrate`; on a server by `ums-migrate`, before UMS starts, because UMS's own login there
can't change tables. `npm test` runs with such a login too, `test/setup.mjs`). A new one gets the next number and a line at the end of
`ums/migrations/fingerprints.txt` (`sha256sum <file>`). Never edit one that a server or the preview has applied: UMS
keeps each file's fingerprint and won't start if one was edited, or if a missing one has a lower number than one it has.

## The Keycloak extension (`keycloak/extension`)

The design's one piece of Keycloak custom code (open question 2), built as
a spike:

- **bcrypt password hashes** (`bcrypt` hash provider). Verify only, so
  imported DINO passwords work and get re-hashed.
- **Pupil PIN credential** (`pupil-pin`), separate from passwords, so the
  realm's password policy does not apply. Hashed with Keycloak's own
  pbkdf2-sha512.
- **Pupil card sign-in form** (school code, pupil ID, PIN). It is in the
  browser flow before the password form and shows only when the app sends
  `pupil_login=pin` on the authorization request. Failed PINs count
  towards brute-force lockout per account, not per IP.
- **`POST /realms/mrsalih/pupil-pin/users/{id}/pin`** so UMS (service
  account with `manage-users`) can set or reset a PIN. The standard admin
  API cannot set a custom credential type.

Keycloak warns that these SPIs are internal and "may change without
notice", so the extension must be re-tested on each Keycloak upgrade.

## End-to-end check

With the stack up, the import and the extra seed done, and Playwright on the
machine:

```sh
node e2e/smoke.cjs
```

It signs in 11 ways through DINO-lite (all the rows of the logins table
above, plus wrong password, wrong PIN, and a teacher making a new PIN pupil
who then signs in).

For the admin connector, `node ums-mcp/test/e2e.js` (after `npm ci` in
`ums-mcp`) signs in the way Claude does and calls all 25 tools: see
[`ums-mcp/README.md`](ums-mcp/README.md).

## Not in the testbed

School applications, invitations being accepted, consent, class transfers,
webhooks, exports, deletion jobs, entitlements beyond the plan rows, the
hosted group picker, and Keycloak logout events. Secrets and passwords here
are for local testing only.
