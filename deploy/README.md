# Deploying UMS to a VPS

This folder runs UMS and Keycloak in production on one Ubuntu server with
Docker Compose:

| Service | What it does |
|---|---|
| `caddy` | HTTPS for both hostnames, with Let's Encrypt certificates it renews itself. The only service with open ports (80 and 443). |
| `keycloak` | Keycloak 26.8.2 in production mode, with the UMS extension (bcrypt password import, pupil PIN sign-in). Realm `mrsalih`. |
| `ums` | The UMS API (`NODE_ENV=production`). |
| `postgres` | PostgreSQL 16. Separate databases and logins for Keycloak and UMS. Not reachable from outside. |
| `ums-mcp` | The admin connector for Claude ([`../testbed/ums-mcp`](../testbed/ums-mcp/README.md)), at `https://<UMS_DOMAIN>/mcp`. Holds no data; forwards to UMS's admin API. |
| `backup` | Backs up both databases and UMS's signing key every night, encrypted to your public key, keeps 14 days, optionally copies them to a second server. |

The images are built from the same code as [`../testbed`](../testbed/README.md),
but nothing from the testbed's test data comes along: no fake DINO database, no
DINO-lite, no test logins, no fixed passwords. The test-data scripts refuse to
run when `NODE_ENV=production`.

All data stays on this server, and on a second backup server only if you name
one. Choose a VPS hosted in Saudi Arabia, and a backup server in Saudi Arabia
too. Nothing in this stack sends personal data to any outside service on its
own. The only outside calls are Docker image downloads and Let's Encrypt, which
sees the two hostnames and nothing else (see [Certificates](#certificates) to
avoid it). The one exception is what a platform admin asks for through the
Claude connector: see [Claude admin connector](#claude-admin-connector) for
exactly what leaves the server that way.

## What it does not do yet

UMS has no admin screens yet. Once deployed, the service runs and people can
sign in to Keycloak. Schools, classes, memberships, guardians and plans can be
managed from Claude through the [admin connector](#claude-admin-connector);
creating logins for people (teachers, PIN pupils) still needs the apps or
scripts. Copying DINO's people and classes in (without changing DINO) is
in [docs/runbooks/dino-migration.md](../docs/runbooks/dino-migration.md):
`scripts/dino-snapshot.sh`, then `scripts/dino-import.sh`.

## 1. Before you start

- **Harden the server first** with [`harden/harden.sh`](harden/README.md):
  admin user with your SSH key, SSH on port 223 with keys only, ufw,
  fail2ban, automatic security updates, time sync, swap, and Docker. It does
  the Docker and firewall points below for you.
- An Ubuntu server (22.04, 24.04 or 26.04) with at least 2 CPUs, 4 GB RAM and 40 GB
  disk. Keycloak alone wants about 1 GB.
- Docker Engine and the Compose plugin:
  [docs.docker.com/engine/install/ubuntu](https://docs.docker.com/engine/install/ubuntu/).
- Two DNS names pointing (A record) at the server, for example
  `auth.mr-salih.org` (Keycloak sign-in pages) and `ums.mr-salih.org` (UMS API).
- Firewall: allow only SSH, 80 and 443.

  ```sh
  sudo ufw allow OpenSSH && sudo ufw allow 80/tcp && sudo ufw allow 443 && sudo ufw enable
  ```

## 2. First-time setup

```sh
git clone https://github.com/LeroySalih/dino-ums.git /opt/dino-ums
cd /opt/dino-ums/deploy
scripts/gen-secrets.sh        # makes .env with random passwords and secrets
nano .env                     # set AUTH_DOMAIN, UMS_DOMAIN, ACME_EMAIL, DINO_URL, UMS_BOOTSTRAP_ADMIN_EMAIL
docker compose up -d --build  # first build takes 5 to 10 minutes
docker compose ps             # wait until all five say "healthy" (or "Up" for caddy)
```

Check it from your own computer:

- `https://<AUTH_DOMAIN>/realms/mrsalih/.well-known/openid-configuration`
  shows JSON whose `issuer` starts with `https://<AUTH_DOMAIN>`.
- `https://<UMS_DOMAIN>/health` shows `{"ok":true}`.
- `https://<AUTH_DOMAIN>/admin` shows "Not Found". That is right: the admin
  console is closed to the internet (next step).

**Keep a copy of `.env`** somewhere safe off the server (a password manager).
It holds the database passwords and client secrets, and a restore on a new
server needs the same file.

### The first site admin

Set `UMS_BOOTSTRAP_ADMIN_EMAIL` in `.env` to an address used for admin work only (GDPR rule 24);
`gen-secrets.sh` has already made `UMS_BOOTSTRAP_ADMIN_PASSWORD`. When UMS starts and has no
active site admin, it makes that login and makes it site admin.

1. Sign in at `https://<UMS_DOMAIN>/admin` with the two values from `.env`. Keycloak asks for a
   new password and a one-time code set-up, so the password in `.env` stops working.
2. Remove both lines from `.env`, then `docker compose up -d ums`.

While there is a site admin the settings do nothing: they never reset a password, and never give
site admin back to a login it was taken from. If that login already exists, it becomes site admin
only if its email address was checked and it is in no school, and it keeps its own password.
`docker compose logs ums | grep bootstrap` says what happened. A server set up with
[`uk/2-install.sh`](uk/README.md) needs none of this: its site admin is `ADMIN_EMAIL` in
`settings.env`. This is UMS's site admin, not Keycloak's console admin (next).

### Keycloak admin console

The console, the admin API and the `master` realm only answer to the IP
addresses in `KC_ADMIN_ALLOW_IPS`. To use it:

1. Find your IP (search "what is my IP"), and set
   `KC_ADMIN_ALLOW_IPS=203.0.113.7/32` in `.env` (several: separate with
   spaces).
2. `docker compose up -d caddy`
3. Open `https://<AUTH_DOMAIN>/admin` and sign in with
   `KC_BOOTSTRAP_ADMIN_USERNAME` / `KC_BOOTSTRAP_ADMIN_PASSWORD` from `.env`.
4. The first time: in the `master` realm, create your own admin user with a
   strong password and 2FA (Authentication, Required actions, Configure OTP),
   give it the `admin` role, sign in as it, then delete `bootstrap-admin`.
5. When you are done, set `KC_ADMIN_ALLOW_IPS` back to `127.0.0.1/32` and run
   `docker compose up -d caddy` again.

UMS talks to Keycloak inside Docker, so closing the console does not affect it.

### The realm

On its first start, Keycloak creates realm `mrsalih` from
[`keycloak/realm/mrsalih-realm.json`](keycloak/realm/mrsalih-realm.json):
the pupil PIN sign-in flow, brute-force protection, HTTPS required, the
`ums-backend` service client, and one app client, `dino`, whose secret and
URLs come from `.env`.

This happens **once**. Later edits to that file, or to `DINO_URL` or
`DINO_CLIENT_SECRET`, are not applied to a realm that exists. Change them in
the admin console (Clients, `dino`). If you change `UMS_BACKEND_CLIENT_SECRET`,
change the `ums-backend` client's secret to match, then
`docker compose up -d ums`.

"Forgot your password?" is off in a new realm, because Keycloak needs an email
server for it. Set up SMTP under Realm settings, Email first, then turn it on
(Realm settings, Login). The UK set-up (`uk/keycloak-setup.sh`) does both.

It sends a link to the address on the person's Keycloak login. UMS puts every
address it holds there. Pupils who joined with an email before 23 December 2026
may not have it yet; run this once (it only reports until `--confirm`):

```sh
docker compose exec ums node scripts/link-reset-emails.js
docker compose exec ums node scripts/link-reset-emails.js --confirm
```

### Sign-in pages in DINO's look

The Keycloak image carries the `dino` login and email theme
([`../testbed/keycloak/themes/dino`](../testbed/keycloak/themes/dino)): every
sign-in page and email says Dino and uses DINO's logo, colours and font, laid
out like Kerf's sign-in page. A new realm gets it from the realm file. A realm
that already exists needs switching once, after the image is rebuilt:

```sh
cd /opt/dino-ums/deploy
git pull
docker compose build keycloak && docker compose up -d keycloak
scripts/set-realm-theme.sh            # asks for the Keycloak admin password
```

`scripts/set-realm-theme.sh keycloak` switches back to Keycloak's own look.
The same is in the admin console: Realm settings, Themes, Login theme and Email
theme. Pupils with a PIN see the pupil card page when the app sends
`pupil_login=pin`, or the class code page with `pupil_login=class`; everyone else sees email or username and password.

### Sign-up (school staff and pupils)

Schools only (Leroy, Dec 5, 2026): there is no public teacher sign-up. Staff
get an account from a **verified** school's invitation; pupils from a class
link in a verified school. People sign up on UMS's page, `https://UMS_DOMAIN/signup`, which then opens
Keycloak's form ([design](../docs/design/08-sign-up.md)). A new realm has it
on from the realm file. A realm that already exists needs it turned on once:

```sh
cd /opt/dino-ums/deploy
git pull
docker compose up -d --build
scripts/enable-signup.sh              # adds the client secret to .env, asks for the Keycloak admin password
scripts/app-signup.sh dino https://dino.mr-salih.org/                    # where UMS may send people back to
scripts/app-signup.sh material-shop https://materials.mr-salih.org/
```

### Adding an app

DINO, the Materials Shop, Database Practice (`db-sim`) and Kerf (`kerf-sabre`)
are in UMS's app list (migration 019). Another app needs no code change:

1. Keycloak admin console, realm `mrsalih`, Clients, Create client: client id
   (usually the app code), client authentication on, standard flow, PKCE S256,
   the app's redirect URI and web origin.
2. UMS site admin, `https://UMS_DOMAIN/admin/apps`, **Add an app**: app code,
   name, Keycloak client id, the app's address, purpose and data used, approved.
   (Or the connector's `add_app`.) The app asks for context tokens with that
   client; their `aud` is the app code.
3. Each school admin switches it on, and can choose which classes it covers.

UMS finds an app by its Keycloak client id in the app table, and the table
wins. `UMS_APPS` in `.env` is only for clients the table doesn't name (today
`dino=dino`, since the testbed's DINO client is `dino-lite`); a new app needs
nothing there. At start-up UMS logs an `[apps]` warning for any `UMS_APPS`
entry that names a missing app or is overridden by the table. Refused
sign-ins are in the audit log as `context.refused.<code>`.

Keycloak must be able to send email (Realm settings, Email), since new
accounts confirm their email. UMS emails school invitations with the same
settings: `enable-signup.sh` copies them from Keycloak into `.env` as
`UMS_SMTP_*` (or run `scripts/use-keycloak-email.sh` on its own, for example
after changing Keycloak's email settings). Without them, inviting returns the
link to send yourself. `scripts/enable-signup.sh off` turns registration off again.

## This installation's switches

UMS runs once per country (Leroy, Dec 20 2026). `UMS_INSTALLATION` in `.env`
picks the preset: `sa` (what the Saudi server has always done) or `uk`. Always set it: without it
UMS runs as `sa` but apps show the UK sign-in notice (GDPR rule 35). Any single switch can be set on its own; see `.env.example` and
`docs/design/13-installations.md`. Site admin shows them at
`/admin/installation`. The ways in (Guest, Pupil, Pupil + Parent, Teacher, School
and Teacher without a school) are not in `.env`: they are all off until a site admin switches them on at
`/admin/sign-in-flows`, for all apps and then app by app. On a server schools use, switch on Teacher and School
for all apps and tick each app straight after the deploy, or nobody from a school can sign in to an app.

- `UMS_ADMIN_CONNECTOR=off` makes UMS refuse every connector call
  (`403 admin_connector_off`). The UK preset has it off.
- `UMS_SCHOOL_PILOTS=on` lets a school run a pilot before it is checked. The UK preset has it off.
- `UMS_REGION_CHECKS=on` (UK preset) needs `UMS_HOSTING_REGION` and
  `UMS_BACKUP_REGION` set to the data region (`GB`), or UMS won't start and the
  deploy rolls back.

## Alerts through ntfy (GDPR rule 26, Dec 22 2026)

UMS pushes its high alerts to our own ntfy, beside the alert email and webhook. The ntfy server is set
up by `ntfy/install.sh`, which also writes `UMS_NTFY_URL`, `UMS_NTFY_TOPIC` and `UMS_NTFY_TOKEN` into
`deploy/.env` here: see [ntfy/README.md](ntfy/README.md), also for the preview. After the next deploy,
`docker compose exec ums node scripts/test-alert.js` sends a test on every channel and prints which
worked.

Messages hold ids, counts and event codes only. UMS refuses to use the public ntfy.sh, plain http to
another machine, or a server without a token; Site admin > Audit log says which channels are on.

## Security basics (GDPR day 2, Dec 20 2026)

Once, after the deploy that brings them (each script is safe to run again):

1. **Pwned Passwords.** `scripts/set-password-policy.sh` sets the realm's password policy to
   `length(8) and notUsername and notEmail and pwnedPasswords(1)`. Keycloak then refuses a new or
   changed password found in Have I Been Pwned's list. Only the first 5 characters of the
   password's SHA-1 are sent (k-anonymity: no password, account or person); if the service can't
   be reached, the password is allowed. Keycloak needs outbound HTTPS to api.pwnedpasswords.com.
2. **Canaries.** `docker compose exec ums node scripts/plant-canaries.js --email <unused address on
   your domain>` plants a bait key and a bait login. Add `--decoy "where"` for a key to put in a
   decoy file (for example `deploy/.env.old`). Any use is refused and logged as `canary.tripped`;
   set `UMS_ALERT_EMAIL` or ntfy (above) to be told at once. Site admin > Installation lists them.
3. **Site admin sign-in.** `scripts/set-admin-two-step.sh` adds the one-time code step to the
   sign-in flow (for anyone who has set one up) and the `amr` token mapper. Then:
   - make a **separate admin login** on an address used for nothing else:
     `docker compose exec ums node scripts/make-platform-admin.js <admin address> --create`;
   - sign in with it at `https://UMS_DOMAIN/admin`, set up the one-time code in an authenticator
     app, sign out and in again (the second sign-in shows "With a one-time code" on
     Site admin > Installation);
   - remove platform admin from the everyday account:
     `... make-platform-admin.js <everyday address> --revoke`;
   - set `UMS_ADMIN_TWO_STEP=on` and `UMS_ADMIN_SEPARATE_LOGIN=on` in `.env`, then
     `docker compose up -d ums`. Reconnect the Claude connector with the admin login.

## Signed out after 2 hours without use

Nothing to run on the server. The Keycloak extension (`SignInTimeLimit.java`) sets the realm's **SSO
Session Idle** to 2 hours and **Remember me** to off each time Keycloak starts, so a normal deploy brings
it to a server that already exists. A change to either in the admin console lasts until the next start:
change the code instead. UMS's own pages have the same limit (`testbed/ums/src/config.js`). The Claude
admin connector is not covered: it uses an offline session, which Keycloak ends after 30 days without use.

## Sign-in events deleted after 30 days

Nothing to run on the server. Keycloak's saved sign-in events hold IP addresses. The extension
(`SavedEvents.java`) sets each time Keycloak starts what it saves (sign-ins, wrong passwords, lockouts, and
changes by admins without their details). UMS copies them into its audit log every minute and keeps them 6
years (`src/keycloakevents.js`, docs/design/20-exports-and-alerts.md). Once the first full copy is done,
UMS tells Keycloak, which from then on deletes events older than 30 days, about every 15 minutes. So a
server that has kept its events for ever loses none; its Keycloak log says "saved events are kept until UMS
has copied them all", then "UMS has copied the saved events". If the copy fails for 24 hours it is a high
alert: put it right within 30 days, or events are lost. This doesn't cover the containers' logs, which are
cut by size.

The same goes for Keycloak's own admin realm (`master`): every sign-in to the admin console, refused
sign-in there and change to its admins is a high alert, yours too.

Five wrong passwords lock a console login (`ConsoleLock.java`, set at each start): 1 minute at first, longer
each time, up to 15 minutes, never for good. Wait, then sign in with the right password.

A change made straight in Keycloak (the console, `kcadm`, our set-up scripts) is a high alert too, so expect
one after running a script in `scripts/` or `uk/` that changes Keycloak.

## Claude admin connector

`ums-mcp` lets a platform admin run UMS from Claude (claude.ai chats and
projects) as a custom connector. Sign-in is through this Keycloak, and every
call goes through UMS's admin API (`/v1/admin`), which checks that you are a
platform admin and writes an audit row (capacity `platform_admin`, app
`ums-admin`) for every call, reads included.

**What Claude sees.** Tool results pass through Claude's servers, which are
outside Saudi Arabia. So UMS cuts every result down before it leaves, in SQL:
ids, codes, counts, statuses, dates, school names, websites and email
domains, and people only as **first name + family initial** ("Sara A.").
Never emails, usernames, full names, PINs or birth dates, and no audit
before/after details. Solo teachers' groups are shown as "Solo teacher: Sam T."
because their names are usually a person's name. There is no option to
reveal more. Things you type into Claude (a school's name, a first name to
search for) do go to Claude.

**Set it up** (once):

1. Make yourself a platform admin. If your login already exists in Keycloak:

   ```sh
   docker compose exec ums node scripts/make-platform-admin.js you@example.sa
   ```

   If not, add `--create`: it makes the Keycloak user and prints a one-time
   password that you change at first sign-in. `--revoke` takes it away.
2. In Claude: Settings, Connectors, Add custom connector.
   - URL: `https://<UMS_DOMAIN>/mcp`
   - OAuth: use your own OAuth client. Client ID `claude-ums-mcp`, client
     secret `CLAUDE_MCP_CLIENT_SECRET` from `.env`.
3. Connect, sign in with your Keycloak login, and ask Claude something like
   "show me schools waiting for verification".

The realm file creates the `claude-ums-mcp` client on first start. If your
realm already existed before this connector was added, create it by hand in
the admin console (Clients, Create client): client ID `claude-ums-mcp`,
client authentication on, standard flow only, valid redirect URI
`https://claude.ai/api/mcp/auth_callback`, PKCE method S256 (Advanced), and
under Client scopes, `claude-ums-mcp-dedicated`, Add mapper, By configuration,
Audience, with included custom audience `https://<UMS_DOMAIN>/mcp` and "Add
to access token" on. Copy its secret into `.env` as `CLAUDE_MCP_CLIENT_SECRET`.

Anyone in the realm can complete the sign-in, but UMS refuses every tool for
an account that is not a platform admin (and audits the refusal). Claude
reaches the server from `160.79.104.0/21`; if you put a firewall rule in front
of port 443, allow that range for both hostnames.

### Removing leftover solo teacher spaces (once, after "schools only")

Self-service sign-up made `solo_teacher` and `personal` groups before Dec 5,
2026. Remove them, with their classes, pupils, sandbox billing and any login
that has no school, after deploying that change:

```sh
cd /opt/dino-ums/deploy
scripts/backup-now.sh
docker compose exec ums node scripts/cleanup-unverified.js             # preview: changes nothing
docker compose exec ums node scripts/cleanup-unverified.js --confirm   # do it
```

It cancels **sandbox** Paddle subscriptions on those groups first, and refuses
if any are live. A teacher who is also at a school keeps their login and
school; a platform admin's login is always kept. Unverified schools are
listed but kept. Then archive the retired Teacher product in the Paddle
sandbox: `docker compose exec ums node scripts/paddle-catalog.js --map`.

### School data agreements (once, when deploying migration 011)

From migration 011 (docs/design/10-school-agreements.md) a school's pupils
and parents can only sign in to apps while the school has a **data agreement**
in force, and only to apps the school has **switched on**. The migration
switches on, at each school, the approved apps its people already use. Before
pupils use UMS apps again, record BISAK's **interim** agreement with the Claude
connector:

1. `list_schools` (search "BISAK") gives the school's `group_id`.
2. `list_people` in that group (first name "Leroy") gives your `person_id`.
3. `record_school_agreement` with that `group_id`, `signer_person_id` and
   `signer_role` (e.g. "School admin"). The placeholder version makes it
   interim. Check with `list_school_agreements`.

School admins sign and switch apps on at `https://<UMS_DOMAIN>/school/<school id>`.

## 3. Upgrades

One step:

```sh
cd /opt/dino-ums
scripts/deploy.sh          # backup, git pull, build, start, health check, free disk, purge build cache
```

It stops at the first error. It pulls first, then takes a backup before rebuilding (`--no-backup`
skips it), and only after `https://UMS_DOMAIN/health` answers does it remove
Docker's build cache and dangling images (`--no-prune` skips that). It never
prunes volumes, so the databases, the signing key and the certificates are
safe. If UMS or Keycloak is not healthy in time it starts Caddy anyway, so
the other sites on the server open, and tries again for about 5 minutes. If that
does not help, or the health check fails, it prints the exact commands to look,
start again or go back.

The same steps by hand:

```sh
cd /opt/dino-ums/deploy
scripts/backup-now.sh                 # a backup just before the upgrade
git pull
docker compose build --pull
docker compose up -d
docker compose ps                     # all healthy again
```

`ums-migrate` applies UMS's database migrations before UMS starts. If it won't start and its log says that a migration "was edited" or
"comes too late", nothing in the database was changed: the release itself is wrong, so go back to the version before (the
commands `scripts/deploy.sh` prints, without restoring a backup) and correct the file in the repo. Keycloak upgrades its
database on start too, but the extension uses Keycloak internals that can
change between versions: test a new Keycloak version on the testbed before
changing the version in `../testbed/keycloak/Dockerfile`.

Migration 040 (pupils' additional fields) saves every additional value encrypted, so set `UMS_FIELD_KEYS` in
`deploy/.env` first (see `.env.example`) and keep a copy outside the server. Without it everything else works,
but saving an additional field answers `503 field_key_missing`.

To go back after a bad upgrade (on the UK server put `sudo -u deploy` before each `git` and `docker`):
`git checkout <previous commit>`, then `docker compose up -d --build`. Restore the backup taken before the
upgrade only if that version can't work with the changed database: everything saved since is lost.
Before the next release, return the server to main (`git checkout main`), or `scripts/deploy.sh` stops.

## 4. Backups

The `backup` service runs at 02:30 Riyadh time every night (`BACKUP_SCHEDULE`
in `.env`, cron format), and once when it starts if there is no backup from
the last 24 hours. Each backup is a folder in `deploy/backups/` (or
`BACKUP_DIR`):

```
backups/20261203T233000Z/
  keycloak.dump.age   Keycloak database: users, passwords (hashed), PINs, clients
  ums.dump.age        UMS database
  ums-data.tgz.age    UMS's token-signing key
  SHA256SUMS          checksums of the three encrypted files
```

### Encryption

Every file is encrypted with [age](https://age-encryption.org) to a **public
key** in `.env` (`BACKUP_AGE_RECIPIENTS`). The matching **private key** stays
with you, never on the server, so someone who copies the server's disk or the
second backup server gets nothing readable from the backups. The dumps stream
straight into age, so no unencrypted copy is written to disk. Without a public
key in `.env`, the backup job refuses to run and `backup` shows as unhealthy.

Make the key pair once, on your own computer (Mac: `brew install age`):

```sh
age-keygen -o ums-backup-key.txt
# prints: Public key: age1...
```

1. Put the whole of `ums-backup-key.txt` in your password manager as a secure
   note named "UMS backup private key". Then delete the file, or keep it in a
   folder only you can read.
2. On the server, add the public key to `deploy/.env`:
   `BACKUP_AGE_RECIPIENTS=age1...`, then `docker compose up -d backup`.
3. Run `scripts/backup-now.sh`, then test it with
   `scripts/verify-backup.sh` (below).

**If you lose the private key, every backup is unreadable.** A second key is a
good safety net: make another pair the same way, store its private key
somewhere separate (printed in a sealed envelope in a safe, or with a person
you trust), and list both public keys, separated by a comma:
`BACKUP_AGE_RECIPIENTS=age1aaa...,age1bbb...`. Either private key can then
restore. To change keys, edit the list and `docker compose up -d backup`; old
backups stay readable only by the old keys until they age out.

Never paste a private key (`AGE-SECRET-KEY-...`) into `.env` or any file on
the server. The backup job refuses one, and `harden/audit.sh` looks for them.

Backups made before encryption was turned on can be encrypted in place (their
plain files are then deleted): `scripts/encrypt-old-backups.sh`.

### Checking a backup

```sh
scripts/verify-backup.sh                    # newest backup
scripts/verify-backup.sh 20261203T233000Z   # a given one
```

It asks you to paste the private key (the `AGE-SECRET-KEY-...` line), checks
the checksums, decrypts the backup into two scratch databases, counts tables
and Keycloak users, and drops them. Live data is not touched and nothing stops.
The key is held in memory only, never written to the server's disk. Do this
once a month and after changing keys, `UMS_FIELD_KEYS` too.

It then tries this server's `UMS_FIELD_KEYS` on every encrypted field in the
backup (pupils' additional fields, parents' email addresses) and says how many
opened, never what is in them. If one can't be opened it ends with `NOT OK` and
says which key is missing or wrong: put the right one back in `.env` from your
copy (after a change of key keep the old one too, after a comma, until every
backup made with it is gone), run `docker compose up -d ums`, and check again.
A backup without encrypted fields passes, and it says that no key could be
checked.

### Keeping and copying

No backup gets older than `BACKUP_KEEP_DAYS` (14), whatever time of day it was made: an hourly check deletes it in
the last three hours before that, also while backups fail, and from the second copy too. The newest whole backup is the one exception: it stays, however old, until there is a new
good one. Each failed run sends an urgent alert to the phone (ntfy, below). `docker compose ps`
shows `backup` as unhealthy if the last good backup is more than 26 hours old.
`docker compose logs backup` shows each run.

An empty UMS is never backed up: with no tables, or with 0 people where the last backup had some, the run fails, sends
the alert and keeps the last good backup. With less than half of the people or logins of last time (from 20 on) the backup is
made and the alert says so, once: the older ones still go within 14 days, so look at once. While a restore runs, a backup waits
(an hour at most, then it fails); a restore waits for a running backup 20 minutes at most, then stops with nothing changed.

The folder is readable only by root. Copies on the same server do not survive
a lost server. For a second copy (it holds only encrypted files), either:

- **rsync to a second server in Saudi Arabia**: set
  `BACKUP_RSYNC_TARGET=user@backup.example.sa:/srv/ums-backups` in `.env`, put
  an SSH key the target accepts in `backup/ssh/id_ed25519` and the target's
  host key in `backup/ssh/known_hosts` (`ssh-keyscan backup.example.sa`), then
  `docker compose up -d backup`. Each night's backup is copied after it is made.
- **a separate disk or volume** from your KSA hosting provider: mount it, and
  set `BACKUP_DIR` to its path.

Take a backup by hand at any time: `scripts/backup-now.sh`.

### Room on the server

Every hour UMS checks the server's disk (80% full), Postgres's connections (80% in use) and the size of each
database (5 GB), and sends an alert, at most once a day for each (`testbed/ums/src/serverlimits.js`).

### Apps' own databases

An app can have a database of its own on UMS's Postgres. The server dashboard makes it, with the passwords, by
running `deploy/preview/app-database.sh <app>` on the preview and `deploy/scripts/app-database.sh <app>` on a live
server. `deploy/postgres/apps.conf` lists the apps and their roles, and the top of `deploy/postgres/app-database.sh`
says what each login is for. The app's server joins the Docker network `apps-db` (made by UMS's compose file) and
connects to `ums-postgres:5432`.

- **Backups:** the dashboard makes them, not the job above, as `<database>_backup`, from inside the Postgres container.
- **A UMS restore or update** leaves these databases, logins and connection rules alone. The apps can't reach
  Postgres for the seconds it restarts, which it does only when its settings or image change.
- **Once an app uses its database, don't go back** to a UMS version without the network `apps-db`: the app would stop.
- **Preview:** `scripts/preview.sh --reset` empties them. The logins come back by themselves; press **Redeploy now**
  for each app it names, so the app makes its tables again.

### UMS's two database logins

UMS runs as `ums_app`, which can read and change rows and nothing else. The tables belong to `ums`, which only
`ums-migrate` uses: it changes the tables before UMS starts, on every `docker compose up -d`, and ends ("Exited (0)" is right).
If it fails, UMS doesn't start: `docker compose logs ums-migrate` says why. The password of `ums_app` is made on the
server by Postgres's health check (`postgres/ums-logins.sh`) and kept in the volume `ums-login`. It is not in `.env` and not in
the backups: a new server, or one that lost it, makes a new one. For a new password, delete the file and start UMS again:
`docker compose exec postgres rm /ums-login/password`, wait 15 seconds, `docker compose restart ums`.

### Postgres's log

It holds no statements, no parameters and only the first line of an error (`command` in `docker-compose.yml`), so
"Key (email)=(...) already exists" and the failing row stay out. The first line can hold a value too, so failed queries
of UMS, Keycloak and the apps aren't there at all: look in their own logs. UMS's says the error's code, table, constraint and
place in the code (`src/why.js`), Keycloak's has no values either. Still in Postgres's log: refused sign-ins, crashes,
damaged tables, and errors of Postgres's own login. The logins get this from `postgres/init.sh` on a new server, and from the backup
container each time it starts on an older one. To see it: `docker compose exec postgres psql -U postgres -c '\drds'`.

## 5. Restore

Have the private key ready (password manager). On the same server:

```sh
cd /opt/dino-ums/deploy
scripts/restore.sh                     # lists backups
scripts/restore.sh 20261203T233000Z    # asks you to type "restore", then for the key
```

It first waits for a backup that is being made, and checks the checksums and that the key can decrypt the backup.
Everything stays open until then. Then it stops Caddy, Keycloak and UMS, and replaces both databases and the
signing key with the backup's. Before UMS opens again, it deletes again everyone
who was deleted after that backup was made (GDPR rule 31): the backup folder's
`deleted-people.csv` lists their ids, when and why, and is updated by every
nightly backup and just before a restore. With more than 30 people it asks first,
in case the restore is there to undo those deletions. If this step stops, UMS
stays closed: sort it out and run `scripts/delete-again.sh`. Anything else changed
after that backup is lost. To read the key from a file instead of pasting:
`scripts/restore.sh -k /path/to/ums-backup-key.txt <timestamp>` (and delete
the file afterwards).

This also works when UMS's or Keycloak's database is empty or gone, as long as Postgres runs. "Back up now" is refused
then, and the dashboard's own restore stops when only Keycloak is empty: use `scripts/restore.sh`.

On a new server (the old one is gone):

1. Do step 1 and the `git clone` from step 2.
2. Copy your saved `.env` into `deploy/`, and the backup folder into
   `deploy/backups/`.
3. Point the DNS names at the new server.
4. Run:

   ```sh
   docker compose build
   docker compose up -d postgres
   scripts/restore.sh <timestamp>
   ```

A new server has only the list from the last copy. For anyone deleted after that, look
at the rights log and the privacy mailbox, and delete them again before the school uses it.

Try a full restore on a spare server now and then, so you know the backups
and your key work end to end.

## 6. Auditing the server

`sudo harden/audit.sh` checks the server from the inside and changes nothing:
SSH settings, users and keys, ufw, fail2ban, open ports, Docker (published
ports, privileged containers), `.env` permissions, backup encryption and age,
disk encryption and kernel settings. See
[harden/README.md](harden/README.md#auditing-the-server). The security check run from your own computer covers what the internet
sees.

## Certificates

Caddy gets free certificates from Let's Encrypt (run from outside Saudi
Arabia; it learns the hostnames only, never user data). To use a certificate
from another provider instead, put the files in `deploy/certs/`, mount that
folder into `caddy` in `docker-compose.yml`, and add
`tls /certs/fullchain.pem /certs/privkey.pem` inside both site blocks of the
`Caddyfile`.

## Day-to-day

| Task | Command |
|---|---|
| Status | `docker compose ps` |
| Logs | `docker compose logs -f --tail 100 keycloak` (or `ums`, `caddy`, `backup`) |
| Restart one service | `docker compose restart ums` |
| Stop everything | `docker compose down` (keeps data; never add `-v`, which deletes it) |
| Database shell | `docker compose exec postgres psql -U postgres -d ums` |

Every service restarts on its own after a crash or a server reboot. Logs are
capped at 100 MB per service.

## Trying the stack without real domains

For a dry run on any machine, in `.env` set `AUTH_DOMAIN=auth.localhost`,
`UMS_DOMAIN=ums.localhost`, `DINO_URL=https://dino.localhost` and
`CADDY_GLOBAL_OPTIONS=local_certs`. Caddy then uses its own self-signed
certificates, so browsers warn. Never use `local_certs` on the real server.
For backups, either make a throwaway key pair (`age-keygen`) or set
`BACKUP_ALLOW_UNENCRYPTED=yes`, which only a dry run should ever have.
