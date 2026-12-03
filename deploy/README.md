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
| `backup` | Backs up both databases and UMS's signing key every night, keeps 14 days, optionally copies them to a second server. |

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
scripts. Moving real DINO data in (`npm run import:dino`) is a later
step, and does not happen until DINO is ready for it.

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
nano .env                     # set AUTH_DOMAIN, UMS_DOMAIN, ACME_EMAIL, DINO_URL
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

"Forgot password" is off, because Keycloak would need an email server. Before
turning it on (Realm settings, Login), set up SMTP under Realm settings, Email
with a mail provider that keeps data in Saudi Arabia.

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

## 3. Upgrades

```sh
cd /opt/dino-ums/deploy
scripts/backup-now.sh                 # a backup just before the upgrade
git pull
docker compose build --pull
docker compose up -d
docker compose ps                     # all healthy again
```

UMS applies its own database migrations on start. Keycloak upgrades its
database on start too, but the extension uses Keycloak internals that can
change between versions: test a new Keycloak version on the testbed before
changing the version in `../testbed/keycloak/Dockerfile`.

To go back after a bad upgrade: `git checkout <previous commit>`,
`docker compose build && docker compose up -d`, and if the database was
changed, restore the backup taken before the upgrade.

## 4. Backups

The `backup` service runs at 02:30 Riyadh time every night (`BACKUP_SCHEDULE`
in `.env`, cron format), and once when it starts if there is no backup from
the last 24 hours. Each backup is a folder in `deploy/backups/` (or
`BACKUP_DIR`):

```
backups/20261203T233000Z/
  keycloak.dump     Keycloak database: users, passwords (hashed), PINs, clients
  ums.dump          UMS database
  ums-data.tgz      UMS's token-signing key
  SHA256SUMS
```

Backups older than `BACKUP_KEEP_DAYS` (14) are deleted. `docker compose ps`
shows `backup` as unhealthy if the last good backup is more than 26 hours old.
`docker compose logs backup` shows each run.

The folder holds personal data, so it is readable only by root. Copies on the
same server do not survive a lost server. For a second copy, either:

- **rsync to a second server in Saudi Arabia**: set
  `BACKUP_RSYNC_TARGET=user@backup.example.sa:/srv/ums-backups` in `.env`, put
  an SSH key the target accepts in `backup/ssh/id_ed25519` and the target's
  host key in `backup/ssh/known_hosts` (`ssh-keyscan backup.example.sa`), then
  `docker compose up -d backup`. Each night's backup is copied after it is made.
- **a separate disk or volume** from your KSA hosting provider: mount it, and
  set `BACKUP_DIR` to its path.

Take a backup by hand at any time: `scripts/backup-now.sh`.

## 5. Restore

On the same server:

```sh
cd /opt/dino-ums/deploy
scripts/restore.sh                     # lists backups
scripts/restore.sh 20261203T233000Z    # asks you to type "restore", then:
```

It stops Caddy, Keycloak and UMS, checks the checksums, replaces both
databases and the signing key with the backup's, and starts everything again.
Anything changed after that backup is lost.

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

Try a restore on a spare server now and then, so you know the backups work.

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
