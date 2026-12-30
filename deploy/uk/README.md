# A new UK server in two scripts

UMS, Keycloak and the deploy dashboard for the UK installation (`UMS_INSTALLATION=uk`,
`mr-salih.uk`) on one fresh Ubuntu server, as one Docker Compose project (`prod-uk`, the stack
file is dino-webhook's `servers/prod-uk/compose.yml`).

- `1-harden.sh`: Cyber Essentials hardening (`../harden/harden.sh` plus ClamAV, ModemManager off,
  no ICMP redirects, Tailscale with SSH). Run twice: the second run locks SSH to keys only.
- `2-install.sh`: makes every secret in `/etc/dino-server/secrets.env` (root only, never printed),
  installs Node.js (for the dashboard's agent), writes UMS's `.env` and the dashboard's settings from it, starts everything, and sets up
  Keycloak (the dashboard's sign-in client, your console admin, realm email), your UMS site
  admin and the dashboard's UMS app, then checks it all answers. Safe to run again.
- `amazon-setup.sh`, `3-offsite.sh`: the nightly off-server copy (below).
- `restore-server.sh`: brings a lost server back from that copy (below).
- `settings.example`: the only file you fill in. Nothing secret goes in it.
- `add-app.sh`: connects an app to its sign-in after Add repo has put it on the server (below).
- `limit-logs.sh`: keeps the logs for 30 days at most (below). `2-install.sh` runs it on a new server.
- `lib-setup.sh`, `keycloak-setup.sh`, `keycloak-app.sh`: the Keycloak and UMS steps. `scripts/release-test.sh` runs
  them twice on its own stack, so the "Tests" check proves them on every change.

**No secret is ever typed, printed or pasted into a chat.** The one you add yourself is the email
password (the same as the KSA server's); the script stops and says when. The backup key's private
half never comes onto the server: only its public `age1...` line goes in the settings.

## Before the scripts

1. Fasthosts: reinstall the server with **Ubuntu 26.04** and set a new root password (save it in
   Apple Passwords as the Fasthosts console login; the scripts never lock it).
2. Fasthosts firewall policy: TCP 22, 80, 443, 2224 and UDP 443, 41641. (22 goes once script 2 has
   run.)
3. DNS (Cloudflare, DNS only): A records `auth`, `ums` and `dashboard` to the server's IP.
4. If this replaces an old server: delete its machine in the Tailscale admin console, delete its
   "prod-uk read-only" deploy key in GitHub (dino-webhook, Settings, Deploy keys), and remove its
   old host key in Blink (Settings, Keys & Hosts, or `ssh-keygen -R <ip>`), or the reconnects warn.

## Run them

As root over SSH (the Fasthosts root password), once:

```sh
apt-get update && apt-get install -y git
git clone https://github.com/LeroySalih/dino-ums.git /opt/dino-ums
install -d -m 700 /etc/dino-server
cp /opt/dino-ums/deploy/uk/settings.example /etc/dino-server/settings.env
nano /etc/dino-server/settings.env        # SSH_PUBKEY, ADMIN_EMAIL, ACME_EMAIL, BACKUP_AGE_RECIPIENTS, SMTP_*
/opt/dino-ums/deploy/uk/1-harden.sh       # asks for your admin user's new sudo password, shows a Tailscale link
```

Then, keeping that session open, log in from a **new** Blink session as your admin user with your
key (port 22 still), and in it:

```sh
sudo /opt/dino-ums/deploy/uk/1-harden.sh  # second run: keys only on 2224, no root
```

Log in again on 2224 (or Tailscale SSH) and:

```sh
sudo /opt/dino-ums/deploy/uk/2-install.sh
```

It stops twice for you: to add `SMTP_PASSWORD` (`sudoedit /etc/dino-server/secrets.env`), and to
add the server's read-only deploy key to dino-webhook in GitHub (it shows the public key and waits).
The first build takes several minutes.

## After the scripts

1. In your own terminal, `sudo less /etc/dino-server/secrets.env` and copy into Apple Passwords:
   `UMS_ADMIN_PASSWORD` (UMS site admin and dashboard, your `ADMIN_EMAIL`), `KC_ADMIN_PASSWORD`
   (Keycloak console, `KC_ADMIN_USER`), and keep copies of `UMS_FIELD_KEYS` and
   `GITHUB_WEBHOOK_SECRET`. Never paste them into a chat.
2. Sign in at `https://ums.<DOMAIN>/admin` and set up the one-time code. Then
   `https://dashboard.<DOMAIN>`.
3. Dashboard, Agents: make the install command for the server and run it; the apps are `ums`
   (`/opt/dino-ums`, `scripts/deploy.sh`) and `dino-webhook` (`/opt/dino-webhook`,
   `servers/prod-uk/deploy-dashboard.sh`).
4. GitHub webhooks on dino-ums and dino-webhook to `https://dashboard.<DOMAIN>/webhook/github`
   with `GITHUB_WEBHOOK_SECRET`.
5. Backups: `cd /opt/dino-ums/deploy && sudo -u deploy scripts/backup-now.sh && sudo -u deploy scripts/verify-backup.sh`.
6. Delete TCP 22 from the Fasthosts policy. Ask Fasthosts about disk encryption at rest.
7. Phone alerts: set up ntfy, [../ntfy/README.md](../ntfy/README.md).
8. Switch on the sign-in flows you want at Site admin > Sign In Flows, for all apps and for each app
   (all start off, also for an app you add later).
9. Audit: `sudo env SSH_PORT=2224 /opt/dino-ums/deploy/harden/audit.sh`, then the dashboard's
   Cyber Essentials page.

The Keycloak console stays closed (`KC_ADMIN_ALLOW_IPS=127.0.0.1/32`). To open it: add your IP
there (`sudoedit /opt/dino-ums/deploy/.env`), then
`cd /opt/dino-webhook/servers/prod-uk && sudo -u deploy docker compose up -d caddy`, and open
`https://auth.<DOMAIN>/admin/master/console/`. If Safari downloads an empty file called "console",
your IP isn't on the list (a VPN changes it).

**Never `docker compose down -v`** on this server: the volumes hold the schools' data.

## Adding an app that signs in through UMS

1. The app's `deploy/dino-app.json` needs an `installations.uk` place with `"generate":
   { "KEYCLOAK_CLIENT_SECRET": "secret" }` (the server makes the secret itself) and
   `"ums": { "name", "purpose", "dataUsed" }`, which schools read on UMS's list of apps.
2. Dashboard, Add repo: run all steps. The app is up, but nobody can sign in to it yet.
3. `sudo /opt/dino-ums/deploy/uk/add-app.sh <app>` (several names at once is fine). It makes the
   Keycloak client and the approved UMS app from that file and the app's own `.env`, and checks the
   sign-in page opens. It also lets the app's server read UMS's feed of deleted people. Run it again
   for an app that was added before 28-12-2026, which could not. Keycloak restarts once, so nobody can sign in anywhere for about a minute.
4. A school admin switches the app on for their school in UMS.

## A server for the previews (prev-uk)

A separate, small server (4 GB is enough) that runs every app's preview with made-up data, and
nothing live. The UK dashboard deploys to it.

1. Harden it with `1-harden.sh`, twice, as above, but **never run `2-install.sh` on it**: that
   installs live UMS.
2. Cloudflare, Networks > Tunnels: make a tunnel called `prev-uk` and copy its Docker command.
3. `sudo /opt/dino-ums/deploy/uk/preview-server.sh`, and paste that command when it asks (typing is
   hidden). It adds swap, Node, the `dino-app` network, a nightly clear-out of old builds and the
   tunnel, and closes ports 80 and 443. Safe to run again; `--new-token` changes the token.
4. UK dashboard, Agents: make the install command for `prev-uk` and run it there. Then Add repo, one
   preview at a time, `dino-ums` before the apps that sign in.

Apps' previews sign in through the UMS preview on the same server. Add repo leaves each app's client
id, address and secret in `/srv/preview/sign-in`, and `deploy/preview/connect-apps.sh` registers them
there and switches them on at the made-up schools. `scripts/preview.sh` runs it on every start, so
`--reset` keeps them.

## Logs: 30 days at most

The UK privacy statement says web server logs, which can hold IP addresses, are kept for 30 days. Docker and
Ubuntu limit logs by size or by number of files, not by age, so `trim-logs.py` deletes old lines every
day at 04:10: every container's log (new apps too), the system journal, the files in `/var/log` and the
login lists. It deletes at 29 days, so nothing passes 30 before the next run. Set it up once, and again
after `trim-logs.py` changes. Nothing restarts:

```sh
sudo /opt/dino-ums/deploy/uk/limit-logs.sh
sudo /opt/dino-ums/deploy/uk/limit-logs.sh check     # any time: how old each log is
```

With `CADDY_ACCESS_LOG=log`, Caddy writes one line per visit to UMS, Keycloak, the dashboard and every app, with the
visitor's IP address, for the daily security scan. A line holds the time, the IP address, GET or POST, the site, the
page's address, the size and the result code, and nothing else about the visitor. From the page's address it leaves
out codes, everything after a `?` and every part with a digit, a capital, an `@` or a `%`, as ids have
(`deploy/Caddyfile`). It is a container's log, so the clean-up covers it. Leave it off until the DPIA names it.

If a run fails, `systemctl --failed` lists `dino-trim-logs`. No backup holds any of these logs. Docker has
no age limit of its own, so the script shortens its files in place: a line written in the same instant
could be lost. Records in the databases (UMS's audit log, Keycloak's sign-in events) have their own limits.

## The off-server copy

Every night the dashboard's agent sends an encrypted copy of everything a new server needs to
Amazon S3 in London: settings and secrets, certificates, the dashboard's data and the newest UMS
and app backups. Amazon gets only encrypted files (and a list of their names and checksums), each
locked for 12 days, so nobody holding the server can delete them, and removed by Amazon within 14.
Set it up once:

1. Dashboard: agent version 11 or later on this server (Agents, make a new install command, run it).
2. Amazon: sign in to the AWS console as the account's admin (with two-step sign-in on), choose
   **Europe (London)** at the top right, open **CloudShell** and run:
   ```sh
   curl -fsSLO https://raw.githubusercontent.com/LeroySalih/dino-ums/main/deploy/uk/amazon-setup.sh
   bash amazon-setup.sh
   ```
   It shows two keys, once. Save the **restore key** in Apple Passwords; it never goes on the server.
3. The server: run this, put in the three values for the server when it says so, and run it again.
   ```sh
   sudo /opt/dino-ums/deploy/uk/3-offsite.sh
   sudoedit /etc/dino-server/offsite.env
   sudo /opt/dino-ums/deploy/uk/3-offsite.sh
   ```
   It sends the first copy. From then on look at the dashboard's Backups page. It also writes
   `OFFSITE_DELETED_AFTER_DAYS=18`: after that many days a copy is surely gone from Amazon, which apps need to know
   before they forget who was deleted. On a server set up earlier, run the script once more to add it.

## Restoring a lost server

First try the quick way: if only the login is lost, allow TCP 2224 again in the Fasthosts firewall
policy and log in with the emergency key. If the server itself is gone or can't be trusted, rebuild
it. You lose what changed since the last nightly copy, and anyone deleted since then is back: delete
them again before you open the server (GDPR rule 31), from the rights log and the privacy mailbox. Have ready, from Apple Passwords: the Amazon
restore key and the backup's private key (`AGE-SECRET-KEY-...`). If a private app (such as Maths
Ranger) is on the server, also make a fine-grained GitHub token that can only read those repos
(Contents: read-only, 1 day): the script asks for it and doesn't keep it.

1. Fasthosts: reinstall with **Ubuntu 26.04** and allow TCP 22 and 2224 in the firewall policy. If
   it is a new server with another IP, change the DNS A records too.
2. Tailscale admin console: delete the old machine. Remove its old host key in Blink.
3. As root over SSH:
   ```sh
   apt-get update && apt-get install -y git
   git clone https://github.com/LeroySalih/dino-ums.git /opt/dino-ums
   /opt/dino-ums/deploy/uk/restore-server.sh
   ```
   Paste the keys when asked, only into that terminal. It checks the copy, puts the settings back
   and goes on into `1-harden.sh`.
4. Log in from a new session as your admin user with your key, then:
   ```sh
   sudo /opt/dino-ums/deploy/uk/1-harden.sh
   sudo /var/lib/dino-restore/restore-server.sh
   ```
   (That is a copy of the script: the code goes back to the version that was running.)
   An app with its own database on UMS's Postgres gets it back here too: empty, with the passwords from its own
   `.env`, before the app starts, and then its data. If a password is missing, only that app is left stopped.
5. Do what it lists at the end. If the old server may have been broken into, also change every
   secret in `/etc/dino-server/secrets.env` and choose a copy from before the break-in in step 3.

The GitHub webhooks, deploy keys and the agent's token all come back. The dashboard's GitHub
connection does not (its key is left out of the copy): connect it again under Add repo.
Practise this once before real schools rely on it (below).

### If it can't be restored within a week

Amazon goes on deleting while no new copies arrive: a copy disappears from the list after about 10 days and is
gone for good on day 13, so with the server lost, the last one is gone about 12 days after it was sent. If
prod-uk is lost and can't be restored within a week, pause that:

1. AWS console, signed in as the account's admin, region **Europe (London)**: **S3**, the bucket `prod-uk-copies-...`.
2. **Management**, lifecycle rule **remove-old-copies**, **Actions**, **Disable**.
3. After the restore, once a new copy has arrived, **Enable** the same rule. Don't leave it off: the copies hold
   people who have been deleted since, and must be gone within 14 days.

### Practising it

On a separate, temporary UK server, never on prod-uk. Everything comes back there, but it can't act as
the real server: its containers can't reach the internet (no emails, payments, notifications or
webhooks), the agent stays off, it sends no copies, and it calls itself `prod-uk-practice`.

1. Fasthosts: make a new server with **Ubuntu 26.04** and the same size as prod-uk. Its firewall
   policy needs only TCP 22 and 2224. Leave 80 and 443 closed. **Don't change any DNS.**
2. Follow steps 3 and 4 above on the new server, but start the script with `--practice`:
   ```sh
   /opt/dino-ums/deploy/uk/restore-server.sh --practice
   ```
   The second run remembers that it is a practice. In Tailscale, leave the real prod-uk alone.
3. Read the checks at the end: they look at this server, not at the live one, and say how many people
   and schools came back and how long it took.
4. The same day, delete the server in Fasthosts and `prod-uk-practice` in Tailscale. It holds real
   people's data.
