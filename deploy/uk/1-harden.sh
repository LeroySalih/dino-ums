#!/usr/bin/env bash
# Script 1 of 2 for a new UK server: hardens a fresh Ubuntu (22.04, 24.04 or 26.04) to the
# Cyber Essentials checks in deploy/harden/audit.sh. Guide: deploy/uk/README.md.
#
#   sudo /opt/dino-ums/deploy/uk/1-harden.sh
#
# Run it twice:
#   1st run: hostname, your admin user and key, firewall, fail2ban, automatic updates, Docker
#            (deploy/harden/harden.sh phase 1), plus ClamAV, ModemManager off, no ICMP
#            redirects, Tailscale with SSH. Asks you for your admin user's sudo password.
#   2nd run, after you have logged in as your admin user WITH YOUR KEY in a new session:
#            SSH keys only on $SSH_PORT, no root login (harden.sh phase 2), then removes root's
#            keys and cloud-init's password-free sudo rule.
# Then run 2-install.sh. Settings: /etc/dino-server/settings.env (settings.example here).
# Never locks the root password: it is the Fasthosts console login.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
SETTINGS="${SETTINGS:-/etc/dino-server/settings.env}"

say()  { printf '\n\033[1m== %s\033[0m\n' "$*"; }
ok()   { printf '   ok: %s\n' "$*"; }
warn() { printf '   \033[33mwarning:\033[0m %s\n' "$*"; }
die()  { printf '\n\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "run with sudo (or as root)."
[[ -f "$SETTINGS" ]] || die "no $SETTINGS yet. Make it first:
   sudo install -d -m 700 /etc/dino-server
   sudo cp $here/settings.example $SETTINGS
   sudoedit $SETTINGS"
# shellcheck disable=SC1090
. "$SETTINGS"
: "${SERVER_NAME:?set SERVER_NAME in $SETTINGS}" "${ADMIN_USER:?set ADMIN_USER in $SETTINGS}" "${SSH_PORT:?set SSH_PORT in $SETTINGS}"
[[ "${SSH_PUBKEY:-}" == ssh-* ]] || die "set SSH_PUBKEY in $SETTINGS to your key's public line (ssh-ed25519 AAAA...)."
export SSH_PORT SSH_PUBKEY

key_login_seen() {
  journalctl -q --no-pager -t sshd -t sshd-session -g "Accepted publickey for $ADMIN_USER " 2>/dev/null | grep -q .
}

# ---------------------------------------------------------------------------
if id "$ADMIN_USER" >/dev/null 2>&1 && [[ -f /etc/dino-server/.hardened-1 ]] && key_login_seen; then
  say "Second run: lock SSH"
  "$here/../harden/harden.sh" "$ADMIN_USER" --lock-ssh

  say "Root's SSH keys and cloud-init's sudo rule"
  if [[ -f /root/.ssh/authorized_keys ]]; then
    mv /root/.ssh/authorized_keys /root/.ssh/authorized_keys.removed
    ok "root's authorized_keys moved aside (root cannot log in over SSH anyway)"
  fi
  f=/etc/sudoers.d/90-cloud-init-users
  if [[ -f "$f" ]]; then
    mv "$f" /root/90-cloud-init-users.removed
    if visudo -c >/dev/null; then ok "removed $f (password-free sudo for cloud-init's user)"
    else mv /root/90-cloud-init-users.removed "$f"; warn "visudo failed, so $f was put back"; fi
  fi
  touch /etc/dino-server/.hardened-2
  cat <<EOF

Hardening done. KEEP THIS SESSION OPEN and check from a NEW session:
  ssh -p $SSH_PORT $ADMIN_USER@<server>   works (your key)
  ssh -p $SSH_PORT root@<server>          refused
  Tailscale SSH to $SERVER_NAME           works
Then run script 2 (it closes port 22 once it sees you logged in on $SSH_PORT):
  sudo $here/2-install.sh
EOF
  exit 0
fi

# ---------------------------------------------------------------------------
say "First run: hostname $SERVER_NAME"
hostnamectl set-hostname "$SERVER_NAME"
if grep -q '^127\.0\.1\.1' /etc/hosts; then sed -i "s/^127\.0\.1\.1.*/127.0.1.1 $SERVER_NAME/" /etc/hosts
else echo "127.0.1.1 $SERVER_NAME" >> /etc/hosts; fi
ok "hostname is $(hostname)"

say "Full upgrade"
export DEBIAN_FRONTEND=noninteractive
apt-get -q update
apt-get -y -q -o Dpkg::Options::=--force-confold full-upgrade
ok "packages up to date"

"$here/../harden/harden.sh" "$ADMIN_USER"

say "Cyber Essentials extras"
apt-get -y -q install clamav clamav-freshclam >/dev/null
systemctl enable --now clamav-freshclam >/dev/null 2>&1 || true
ok "ClamAV installed, signatures update daily"
if systemctl list-unit-files ModemManager.service >/dev/null 2>&1 && systemctl is-enabled ModemManager >/dev/null 2>&1; then
  systemctl disable --now ModemManager >/dev/null 2>&1 || true
  ok "ModemManager off (a server has no modem)"
fi
cat > /etc/sysctl.d/60-no-redirects.conf <<'EOF'
# Written by deploy/uk/1-harden.sh: a server is not a router.
net.ipv4.conf.all.send_redirects = 0
net.ipv4.conf.default.send_redirects = 0
net.ipv4.conf.all.accept_redirects = 0
net.ipv4.conf.default.accept_redirects = 0
EOF
sysctl -q --system
ok "ICMP redirects off"
apt-get -y -q autoremove >/dev/null
ok "unused packages removed"

say "Tailscale"
if ! command -v tailscale >/dev/null; then
  curl -fsSL https://tailscale.com/install.sh | sh
fi
ufw allow 41641/udp comment tailscale >/dev/null
if tailscale status >/dev/null 2>&1; then
  tailscale set --ssh --hostname="$SERVER_NAME" --accept-dns=false
  ok "already on the tailnet as $(tailscale ip -4 | head -n 1)"
else
  echo "   Open the login link below on your iPad and approve $SERVER_NAME."
  tailscale up --ssh --hostname="$SERVER_NAME" --accept-dns=false
  ok "on the tailnet as $(tailscale ip -4 | head -n 1)"
fi
echo "   In the Tailscale admin console: $SERVER_NAME > ... > Disable key expiry."

touch /etc/dino-server/.hardened-1
ip4="$(curl -fsS4 --max-time 5 https://ifconfig.me 2>/dev/null || hostname -I | awk '{print $1}')"
cat <<EOF

First run done. KEEP THIS SESSION OPEN. Next:
  1. From your iPad, in a NEW Blink session, log in as $ADMIN_USER with your key (port 22 still):
       ssh -i <your key> $ADMIN_USER@$ip4
  2. In that new session run this script again:
       sudo $here/1-harden.sh
EOF
