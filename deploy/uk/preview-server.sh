#!/usr/bin/env bash
# Prepares a hardened server to run the previews (prev-uk; Leroy, 29-12-2026). Run it after both
# runs of 1-harden.sh, in place of 2-install.sh, which is for the live server:
#
#   sudo /opt/dino-ums/deploy/uk/preview-server.sh               set up, or put right
#   sudo /opt/dino-ums/deploy/uk/preview-server.sh --new-token   the same, with another tunnel token
#
# It adds: swap if there is none, Node (for the dashboard's agent), the dino-app network, a daily
# clear-out of old builds, and the Cloudflare tunnel, which is how the previews are reached. It asks
# once for the tunnel's token (typing is hidden) and keeps it in a file only root can read. It closes
# ports 80 and 443, which the tunnel doesn't need. After it, install the dashboard's agent.
# Previews hold made-up data only. Safe to run again.
set -euo pipefail
say()  { printf '\n\033[1m== %s\033[0m\n' "$*"; }
ok()   { printf '   ok: %s\n' "$*"; }
die()  { printf '\n\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }
CONF="${CONF:-/etc/dino-preview}"

# The token itself, also when Cloudflare's whole command was pasted. Nothing if there is none.
tunnel_token() {
  local t
  t="$(grep -oE 'eyJ[A-Za-z0-9+/=_-]{60,}' <<<"$1" | tail -n 1)" || return 1
  base64 -d <<<"$t" 2>/dev/null | grep -q '"t":' || return 1
  printf '%s' "$t"
}
[[ "${1:-}" == --test-token ]] && { tunnel_token "$(cat)" >/dev/null; exit; }   # preview-server-test.sh

[[ $EUID -eq 0 ]] || die "run with sudo."
[[ -z "${1:-}" || "$1" == --new-token ]] || die "unknown option $1"
[[ -f /etc/dino-server/.hardened-2 ]] || die "harden this server first: run deploy/uk/1-harden.sh twice (its last lines say how)."
[[ ! -f /etc/dino-server/secrets.env && ! -d /etc/dino-webhook ]] || die "this is a live server (it has UMS's or the dashboard's settings). Previews must not run here."
docker compose version >/dev/null 2>&1 || die "Docker is missing: run deploy/uk/1-harden.sh again."

say "Swap"
if swapon --noheadings | grep -q .; then ok "already on"
else
  fallocate -l 4G /swapfile; chmod 600 /swapfile; mkswap /swapfile >/dev/null; swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >>/etc/fstab
  ok "4 GB"
fi

say "Node"
node_major() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }
if (( $(node_major) < 18 )); then
  export DEBIAN_FRONTEND=noninteractive
  apt-get -q update >/dev/null; apt-get -y -q install nodejs >/dev/null
fi
(( $(node_major) >= 18 )) || die "Ubuntu's own Node is too old here ($(node -v 2>/dev/null || echo none)); version 18 or later is needed."
ok "$(node -v)"

say "Folders and network"
install -d -m 755 /srv/preview
docker network inspect dino-app >/dev/null 2>&1 || docker network create dino-app >/dev/null
ok "/srv/preview, network dino-app"

say "Old builds are cleared every night"
cat >/etc/systemd/system/dino-preview-clean.service <<'EOF'
[Unit]
Description=Clear preview builds not used for three days (never volumes)
[Service]
Type=oneshot
ExecStart=/usr/bin/docker builder prune -af --filter until=72h
ExecStart=/usr/bin/docker image prune -f
EOF
cat >/etc/systemd/system/dino-preview-clean.timer <<'EOF'
[Unit]
Description=Clear old preview builds every night
[Timer]
OnCalendar=*-*-* 03:30:00
Persistent=true
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now dino-preview-clean.timer >/dev/null 2>&1
ok "at 03:30"

say "Cloudflare tunnel"
install -d -m 700 "$CONF"
if [[ ! -s "$CONF/tunnel.env" || "${1:-}" == --new-token ]]; then
  [[ -t 0 ]] || die "run this in a terminal: it asks for the tunnel's token."
  echo "   In Cloudflare: Networks > Tunnels > prev-uk > Docker. Copy the command it shows and paste it here."
  read -rsp "   Token or whole command (hidden): " pasted; echo
  token="$(tunnel_token "$pasted")" || die "that has no tunnel token in it. Nothing was saved."
  unset pasted
  ( umask 077; printf 'TUNNEL_TOKEN=%s\n' "$token" >"$CONF/tunnel.env" )
  unset token
fi
cat >"$CONF/compose.yml" <<'EOF'
# Written by dino-ums deploy/uk/preview-server.sh. The previews' way in: no open ports.
name: dino-tunnel
services:
  cloudflared:
    image: cloudflare/cloudflared:latest
    command: tunnel --no-autoupdate run
    env_file: [tunnel.env]
    restart: unless-stopped
    networks: [dino-app]
    logging: { driver: json-file, options: { max-size: "10m", max-file: "3" } }
networks:
  dino-app: { external: true }
EOF
docker compose -f "$CONF/compose.yml" pull -q
docker compose -f "$CONF/compose.yml" up -d --force-recreate
connected=
for _ in $(seq 30); do
  if docker compose -f "$CONF/compose.yml" logs cloudflared 2>&1 | grep -q 'Registered tunnel connection'; then connected=1; break; fi
  sleep 2
done
[[ -n "$connected" ]] || die "the tunnel did not connect within a minute. See: sudo docker compose -f $CONF/compose.yml logs
   If the token was wrong, run this again with --new-token."
ok "connected"

say "Ports"
if command -v ufw >/dev/null; then
  for p in 80/tcp 443/tcp 443/udp; do ufw delete allow "$p" >/dev/null 2>&1 || true; done
  ok "80 and 443 are closed; the tunnel needs neither"
fi
echo
echo "Done. Next: on the UK dashboard, open Agents, make the install command for prev-uk and run it here."
