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
- `settings.example`: the only file you fill in. Nothing secret goes in it.
- `lib-setup.sh`, `keycloak-setup.sh`: the Keycloak and UMS steps. `scripts/release-test.sh` runs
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
8. Audit: `sudo env SSH_PORT=2224 /opt/dino-ums/deploy/harden/audit.sh`, then the dashboard's
   Cyber Essentials page.

The Keycloak console stays closed (`KC_ADMIN_ALLOW_IPS=127.0.0.1/32`). To open it: add your IP
there (`sudoedit /opt/dino-ums/deploy/.env`), then
`cd /opt/dino-webhook/servers/prod-uk && sudo -u deploy docker compose up -d caddy`, and open
`https://auth.<DOMAIN>/admin/master/console/`. If Safari downloads an empty file called "console",
your IP isn't on the list (a VPN changes it).

**Never `docker compose down -v`** on this server: the volumes hold the schools' data.
