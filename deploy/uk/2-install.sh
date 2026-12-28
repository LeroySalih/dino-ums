#!/usr/bin/env bash
# Script 2 of 2 for a new UK server: installs UMS, Keycloak and the deploy dashboard as one
# Docker Compose project (dino-webhook servers/prod-uk/compose.yml). Run after 1-harden.sh:
#
#   sudo /opt/dino-ums/deploy/uk/2-install.sh
#
# Every password and key is made here, into /etc/dino-server/secrets.env (root only), and is
# never printed. The only secret you put in yourself is SMTP_PASSWORD (the KSA email password);
# the script stops and says when. Safe to run again: it keeps what exists and fixes the rest.
# Guide: deploy/uk/README.md.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
UMS_DIR="$(cd "$here/../.." && pwd)"            # /opt/dino-ums
DEPLOY="$UMS_DIR/deploy"
WEBHOOK_DIR=/opt/dino-webhook
STACK="$WEBHOOK_DIR/servers/prod-uk"
PROJECT=prod-uk                                   # the name in servers/prod-uk/compose.yml
CONF=/etc/dino-server
SETTINGS="$CONF/settings.env"
SECRETS="$CONF/secrets.env"

say()  { printf '\n\033[1m== %s\033[0m\n' "$*"; }
ok()   { printf '   ok: %s\n' "$*"; }
warn() { printf '   \033[33mwarning:\033[0m %s\n' "$*"; }
die()  { printf '\n\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "run with sudo."
[[ -f "$SETTINGS" ]] || die "no $SETTINGS (see 1-harden.sh)."
[[ -f "$CONF/.hardened-2" ]] || die "run 1-harden.sh (both runs) first."
# shellcheck disable=SC1090
. "$SETTINGS"
for v in SERVER_NAME ADMIN_USER SSH_PORT DOMAIN ADMIN_EMAIL ACME_EMAIL BACKUP_AGE_RECIPIENTS; do
  [[ -n "${!v:-}" ]] || die "set $v in $SETTINGS (sudoedit $SETTINGS)."
done
[[ "$BACKUP_AGE_RECIPIENTS" == age1* ]] || die "BACKUP_AGE_RECIPIENTS must be the PUBLIC key (age1...). Never the AGE-SECRET-KEY."
AUTH_DOMAIN="${AUTH_DOMAIN:-auth.$DOMAIN}"
UMS_DOMAIN="${UMS_DOMAIN:-ums.$DOMAIN}"
DASHBOARD_DOMAIN="${DASHBOARD_DOMAIN:-dashboard.$DOMAIN}"
KC_ADMIN_USER="${KC_ADMIN_USER:-keycloak-admin}"
DATA_REGION="${DATA_REGION:-GB}"

rand() { openssl rand -base64 48 | tr -d '/+=\n' | cut -c1-"${1:-40}"; }
# Sets KEY=value in a file without printing it; keeps the file's owner and mode and every other line.
setkey() {
  local file="$1" key="$2" val="$3" tmp
  tmp="$(mktemp)"
  awk -v k="$key" -v line="$key=$val" 'BEGIN{d=0} index($0, k"=")==1 { if (!d) print line; d=1; next } { print } END{ if (!d) print line }' "$file" > "$tmp"
  cat "$tmp" > "$file"; rm -f "$tmp"
}
getkey() { grep -E "^$2=" "$1" 2>/dev/null | tail -n 1 | cut -d= -f2- || true; }
compose_all() { (cd "$STACK" && sudo -u deploy docker compose "$@"); }

# ---------------------------------------------------------------------------
say "Port 22"
if ss -Htn state established "( sport = :$SSH_PORT )" | grep -q .; then
  if ufw status | grep -qE '^22/tcp +ALLOW'; then
    ufw delete allow 22/tcp >/dev/null; ufw delete allow 22 >/dev/null 2>&1 || true
    ok "closed 22 in ufw (someone is logged in on $SSH_PORT)"
  else ok "22 already closed in ufw"; fi
  echo "   Also delete the TCP 22 rule from the Fasthosts firewall policy."
else
  warn "nobody is logged in on $SSH_PORT, so 22 stays open. Log in on $SSH_PORT and run this again to close it."
fi

# ---------------------------------------------------------------------------
say "Secrets file $SECRETS"
umask 077
[[ -f "$SECRETS" ]] || { printf '# Made by deploy/uk/2-install.sh. Root only. Never paste this file or its values anywhere.\n' > "$SECRETS"; }
chown root:root "$SECRETS"; chmod 600 "$SECRETS"
made=()
for key in POSTGRES_PASSWORD KEYCLOAK_DB_PASSWORD UMS_DB_PASSWORD KC_BOOTSTRAP_ADMIN_PASSWORD UMS_BACKEND_CLIENT_SECRET \
           DINO_CLIENT_SECRET CLAUDE_MCP_CLIENT_SECRET UMS_SIGNUP_CLIENT_SECRET \
           KC_ADMIN_PASSWORD UMS_ADMIN_PASSWORD DASHBOARD_KC_CLIENT_SECRET GITHUB_WEBHOOK_SECRET; do
  [[ -n "$(getkey "$SECRETS" "$key")" ]] && continue
  setkey "$SECRETS" "$key" "$(rand 40)"; made+=("$key")
done
if [[ -z "$(getkey "$SECRETS" UMS_FIELD_KEYS)" ]]; then
  setkey "$SECRETS" UMS_FIELD_KEYS "k1:$(openssl rand -base64 32)"; made+=(UMS_FIELD_KEYS)
fi
grep -q '^SMTP_PASSWORD=' "$SECRETS" || { printf '# The KSA email password (UMS_SMTP_PASSWORD on the KSA server). Paste it after the =.\nSMTP_PASSWORD=\n' >> "$SECRETS"; }
umask 022
(( ${#made[@]} )) && ok "made: ${made[*]}" || ok "all secrets already there"
if [[ -n "${SMTP_HOST:-}" && -z "$(getkey "$SECRETS" SMTP_PASSWORD)" ]]; then
  die "add the email password, then run this again:
   sudoedit $SECRETS        (fill in SMTP_PASSWORD=, the same as the KSA server's UMS_SMTP_PASSWORD)"
fi
sec() { getkey "$SECRETS" "$1"; }

# ---------------------------------------------------------------------------
say "Node.js (the dashboard's agent needs 18 or later)"
node_major() { node -v 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/'; }
if [[ "$(node_major)" -lt 18 ]]; then   # empty (no node) counts as 0
  DEBIAN_FRONTEND=noninteractive apt-get -y -q install nodejs >/dev/null
fi
[[ "$(node_major)" -ge 18 ]] || die "Node.js $(node -v 2>/dev/null || echo missing) is too old for the agent. Install 22: curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash - && sudo apt-get install -y nodejs"
ok "Node.js $(node -v)"

# ---------------------------------------------------------------------------
say "User deploy (runs the stack)"
if ! id deploy >/dev/null 2>&1; then
  useradd --system --create-home --shell /bin/bash deploy
  ok "made user deploy"
fi
usermod -aG docker deploy
git config --system --get-all safe.directory | grep -qx '*' || git config --system --add safe.directory '*'
chown -R deploy:deploy "$UMS_DIR"
ok "deploy owns $UMS_DIR and can run docker"

# ---------------------------------------------------------------------------
say "Dashboard code ($WEBHOOK_DIR)"
dh=/home/deploy
if [[ ! -f "$dh/.ssh/dino-webhook" ]]; then
  sudo -u deploy install -d -m 700 "$dh/.ssh"
  sudo -u deploy ssh-keygen -q -t ed25519 -N '' -C "$SERVER_NAME read-only" -f "$dh/.ssh/dino-webhook"
fi
if ! grep -q 'Host github-dino-webhook' "$dh/.ssh/config" 2>/dev/null; then
  sudo -u deploy tee -a "$dh/.ssh/config" >/dev/null <<'EOF'
Host github-dino-webhook
  HostName github.com
  User git
  IdentityFile ~/.ssh/dino-webhook
  IdentitiesOnly yes
  StrictHostKeyChecking accept-new
EOF
  chmod 600 "$dh/.ssh/config"
fi
repo=git@github-dino-webhook:LeroySalih/dino-webhook.git
until sudo -u deploy git ls-remote "$repo" HEAD >/dev/null 2>&1; do
  cat <<EOF

   GitHub doesn't know this server's key yet. In GitHub: LeroySalih/dino-webhook > Settings >
   Deploy keys > Add deploy key. Title "$SERVER_NAME read-only", leave "Allow write access" OFF,
   and paste this PUBLIC key (safe to copy; it is not a secret):

$(cat "$dh/.ssh/dino-webhook.pub")

EOF
  read -r -p "   Press Enter once it is added (Ctrl-C to stop)... " _ </dev/tty
done
ok "GitHub accepts the read-only key"
if [[ ! -d "$WEBHOOK_DIR/.git" ]]; then
  install -d -o deploy -g deploy "$WEBHOOK_DIR"
  sudo -u deploy git clone -q "$repo" "$WEBHOOK_DIR"
  ok "cloned dino-webhook"
else
  sudo -u deploy git -C "$WEBHOOK_DIR" pull -q --ff-only && ok "dino-webhook up to date"
fi
[[ -f "$STACK/compose.yml" ]] || die "$STACK/compose.yml is missing (dino-webhook main should have it)."
sudo -u deploy ln -sfn "$STACK/ums.override.yml" "$DEPLOY/docker-compose.override.yml"
ok "UMS's Caddy also serves the dashboard (docker-compose.override.yml)"

# ---------------------------------------------------------------------------
say "UMS settings ($DEPLOY/.env)"
env="$DEPLOY/.env"
[[ -f "$env" ]] || { sudo -u deploy cp "$DEPLOY/.env.example" "$env"; }
chown deploy:deploy "$env"; chmod 600 "$env"
smtp_from="${SMTP_FROM:-$DOMAIN <no-reply@$DOMAIN>}"
while IFS='=' read -r k v; do setkey "$env" "$k" "$v"; done <<EOF
COMPOSE_PROJECT_NAME=$PROJECT
AUTH_DOMAIN=$AUTH_DOMAIN
UMS_DOMAIN=$UMS_DOMAIN
DASHBOARD_DOMAIN=$DASHBOARD_DOMAIN
ACME_EMAIL=$ACME_EMAIL
DINO_URL=https://dino.$DOMAIN
KC_ADMIN_ALLOW_IPS=127.0.0.1/32
BACKUP_AGE_RECIPIENTS=$BACKUP_AGE_RECIPIENTS
TZ=${TZ:-Europe/London}
UMS_INSTALLATION=${UMS_INSTALLATION:-uk}
UMS_DATA_REGION=$DATA_REGION
UMS_HOSTING_REGION=$DATA_REGION
UMS_BACKUP_REGION=$DATA_REGION
UMS_SMTP_HOST=${SMTP_HOST:-}
UMS_SMTP_PORT=${SMTP_PORT:-587}
UMS_SMTP_USER=${SMTP_USER:-}
UMS_SMTP_FROM=$smtp_from
EOF
for key in POSTGRES_PASSWORD KEYCLOAK_DB_PASSWORD UMS_DB_PASSWORD KC_BOOTSTRAP_ADMIN_PASSWORD UMS_BACKEND_CLIENT_SECRET \
           DINO_CLIENT_SECRET CLAUDE_MCP_CLIENT_SECRET UMS_SIGNUP_CLIENT_SECRET UMS_FIELD_KEYS; do
  setkey "$env" "$key" "$(sec "$key")"
done
setkey "$env" UMS_SMTP_PASSWORD "$(sec SMTP_PASSWORD)"
ok "written from settings.env and secrets.env"

# ---------------------------------------------------------------------------
say "Dashboard settings (/etc/dino-webhook)"
install -d -m 755 /etc/dino-webhook
denv=/etc/dino-webhook/env
[[ -f "$denv" ]] || : > "$denv"
chown root:deploy "$denv"; chmod 640 "$denv"
while IFS='=' read -r k v; do setkey "$denv" "$k" "$v"; done <<EOF
BASE_URL=https://$DASHBOARD_DOMAIN
GITHUB_OWNER=LeroySalih
KC_URL=https://$AUTH_DOMAIN
KC_REALM=mrsalih
KC_CLIENT_ID=dino-webhook
UMS_URL=https://$UMS_DOMAIN
ADMIN_EMAILS=$ADMIN_EMAIL
STEPUP_SECONDS=120
SESSION_HOURS=8
EOF
setkey "$denv" KC_CLIENT_SECRET "$(sec DASHBOARD_KC_CLIENT_SECRET)"
setkey "$denv" GITHUB_WEBHOOK_SECRET "$(sec GITHUB_WEBHOOK_SECRET)"
dcfg=/etc/dino-webhook/deploy.config.json
if [[ ! -f "$dcfg" ]]; then
  cat > "$dcfg" <<EOF
{
  "servers": { "$SERVER_NAME": { "agent": true, "label": "$SERVER_NAME", "environment": "prod" } },
  "projects": [
    { "name": "ums", "description": "UMS and Keycloak ($AUTH_DOMAIN, $UMS_DOMAIN)", "repo": "LeroySalih/dino-ums", "branch": "main", "server": "$SERVER_NAME", "timeoutMinutes": 30 },
    { "name": "dino-webhook", "description": "This dashboard ($DASHBOARD_DOMAIN)", "repo": "LeroySalih/dino-webhook", "branch": "main", "server": "$SERVER_NAME", "timeoutMinutes": 10 }
  ]
}
EOF
  chmod 644 "$dcfg"
fi
ok "env and deploy.config.json in place"

# ---------------------------------------------------------------------------
say "DNS"
ip4="$(curl -fsS4 --max-time 5 https://ifconfig.me 2>/dev/null || true)"
for h in "$AUTH_DOMAIN" "$UMS_DOMAIN" "$DASHBOARD_DOMAIN"; do
  got="$(getent ahostsv4 "$h" | awk 'NR==1{print $1}')"
  if [[ -n "$ip4" && "$got" != "$ip4" ]]; then die "$h points at '${got:-nothing}', not this server ($ip4). Fix the A record (DNS only), wait a few minutes, run again."; fi
  ok "$h -> ${got:-?}"
done

# ---------------------------------------------------------------------------
say "Start everything (project $PROJECT; the first build takes several minutes)"
compose_all up -d --build
wait_healthy() {
  local svc="$1" cid s i
  for i in $(seq 1 60); do
    cid="$(compose_all ps -q "$svc" 2>/dev/null)"
    s="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null || true)"
    [[ "$s" == healthy ]] && { ok "$svc is healthy"; return 0; }
    sleep 10
  done
  die "$svc is not healthy after 10 minutes: cd $STACK && sudo -u deploy docker compose logs $svc | tail -n 50"
}
wait_healthy postgres; wait_healthy keycloak; wait_healthy ums

# ---------------------------------------------------------------------------
say "Keycloak: dashboard sign-in, your admins, email"
# shellcheck source=deploy/uk/lib-setup.sh
. "$here/lib-setup.sh"
dc() { (cd "$STACK" && docker compose "$@"); }    # as root: sudo would drop KC_SETUP_SECRET
kc_ready() { wait_healthy keycloak; }
DASH_SECRET="$(sec DASHBOARD_KC_CLIENT_SECRET)"; ADMIN_PW="$(sec UMS_ADMIN_PASSWORD)"
KC_ADMIN_PW="$(sec KC_ADMIN_PASSWORD)"; SMTP_PW="$(sec SMTP_PASSWORD)"
ORG_NAME="$DOMAIN"; DASHBOARD_URL="https://$DASHBOARD_DOMAIN"; SMTP_FROM="$smtp_from"
uk_keycloak_setup

# ---------------------------------------------------------------------------
say "UMS: site admin and the dashboard app"
uk_ums_setup
compose_all restart dashboard >/dev/null
wait_healthy dashboard

# ---------------------------------------------------------------------------
say "Logs: 30 days at most"
"$here/limit-logs.sh"

# ---------------------------------------------------------------------------
say "Checks"
fails=0
chk() { if curl -fsS --max-time 15 "$2" >/dev/null; then ok "$1"; else warn "$1 failed: $2"; fails=$((fails+1)); fi; }
chk "UMS answers" "https://$UMS_DOMAIN/health"
chk "Keycloak realm answers" "https://$AUTH_DOMAIN/realms/mrsalih/.well-known/openid-configuration"
chk "dashboard answers" "https://$DASHBOARD_DOMAIN/health"
curl -fsS "https://$UMS_DOMAIN/health" | grep -q "\"installation\":\"${UMS_INSTALLATION:-uk}\"" && ok "UMS installation is ${UMS_INSTALLATION:-uk}" || { warn "UMS does not report installation ${UMS_INSTALLATION:-uk}"; fails=$((fails+1)); }
(( fails == 0 )) || die "$fails check(s) failed (Let's Encrypt can take a minute on the first run: run this again)."

cat <<EOF

Installed. Your logins (the passwords are in $SECRETS; open it ONLY in your own terminal with
  sudo less $SECRETS
and copy each into Apple Passwords; never paste them into a chat):
  UMS site admin and dashboard   $ADMIN_EMAIL           UMS_ADMIN_PASSWORD   https://$UMS_DOMAIN/admin
  Keycloak console (master)      $KC_ADMIN_USER         KC_ADMIN_PASSWORD    (console closed; see README)
  Also keep a copy of            UMS_FIELD_KEYS (losing it loses encrypted pupil fields)
                                 GITHUB_WEBHOOK_SECRET (for the GitHub webhooks, next step)
Both logins ask you to set up a one-time code at first sign-in.

Next (deploy/uk/README.md, "After the scripts"): sign in to https://$DASHBOARD_DOMAIN, add the
agent and the GitHub webhooks, test a backup, run the audit:
  sudo env SSH_PORT=$SSH_PORT $DEPLOY/harden/audit.sh
EOF
