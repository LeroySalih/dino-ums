# Our own ntfy server

Phone alerts from UMS (GDPR design rule 26), in one container behind the server's Caddy at
`https://ntfy.<DOMAIN>`. It runs on prod-uk **for now** (Leroy, 22 Dec 2026). Rule 26 wants it on a
separate dashboard server, apart from UMS, so **move it before real pupil data goes in**: until then,
if prod-uk goes down, its alerts go down too.

- Its own Compose project in `/opt/ntfy`, so nothing here touches UMS's containers. Caddy reads its
  address from `/etc/dino-caddy/apps/ntfy.caddy` and reaches it over the `dino-app` network, as for
  the apps (dino-webhook, `servers/prod-uk/README.md`).
- Two private topics, `ums-live` and `ums-preview`. Each UMS has a token that can only write to its
  own; the phone's login can only read. Nobody else gets in.
- Passwords and tokens are made on the server in `/etc/dino-server/ntfy.env` (root only) and never
  printed. `server.yml` is written from them.
- For instant alerts on an iPhone, ntfy's public relay is told only a message id and a hash of the
  topic's address, never the text; the phone then fetches the message from our server.
- Messages are kept 12 hours. There is nothing to back up.

## Set it up

Needs the dashboard's code from 22 Dec 2026 or later on the server (it gives Caddy the `dino-app`
network and `/etc/dino-caddy/apps`), and Caddy restarted after that deploy. The script says so if not.

1. Cloudflare: an A record `ntfy` to the server's IP, **DNS only** (grey cloud).
2. On the server, one line at a time (`main` in place of the branch once this is merged):

   ```sh
   cd /opt/dino-ums && sudo -u deploy git fetch origin main
   sudo mkdir -p /opt/ntfy
   sudo -u deploy git archive FETCH_HEAD:deploy/ntfy | sudo tar x -C /opt/ntfy
   sudo /opt/ntfy/install.sh
   ```

   It stops and says what to do if something is missing, and is safe to run again.
3. In the ntfy phone app: add the server, user and password as the script says, make it the default
   server, and subscribe to `ums-live`.
4. `sudo /opt/ntfy/install.sh test` sends a message that should arrive as a notification.

The script also puts UMS's address, topic and token in `/opt/dino-ums/deploy/.env`. UMS uses them from
its next deploy; then `docker compose exec ums node scripts/test-alert.js` in `/opt/dino-ums/deploy`
tests UMS itself.

For the preview, copy `UMS_PREVIEW_TOKEN` from `ntfy.env` into `.env.preview` on coding, in your own
terminals only: `PREVIEW_NTFY_URL=https://ntfy.<DOMAIN>`, `PREVIEW_NTFY_TOPIC=ums-preview`,
`PREVIEW_NTFY_TOKEN=...`. Then redeploy the preview, and subscribe to `ums-preview`.

## Later

- **Update ntfy:** Dependabot opens a pull request with the new version. After the merge and the
  Approve on the UK dashboard, run `sudo /opt/dino-ums/deploy/uk/update-images.sh` on prod-uk. It
  updates Caddy and ntfy, checks them, and puts the old version back if a check fails (`check` at the
  end only lists how old every image is).
- **Change a token or the phone's password:** delete its line in `ntfy.env` (`sudoedit`), run
  `install.sh`, then redeploy UMS or change the phone's login.
- **Move it:** copy `/etc/dino-server/ntfy.env` and `/opt/ntfy` to the new server, point the DNS record
  there and run `install.sh`. It needs a Caddy that reads `/etc/dino-caddy/apps` and the `dino-app`
  network. UMS's settings stay the same. Then on the old server: `docker compose down` in
  `/opt/ntfy`, and delete `/etc/dino-caddy/apps/ntfy.caddy`.

`test.sh` runs the installer against a throwaway Caddy; `scripts/release-test.sh` runs it too.
