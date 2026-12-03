#!/usr/bin/env bash
# Hardens a fresh Ubuntu 22.04, 24.04 or 26.04 VPS for the UMS deploy. Safe to run again.
#
#   sudo deploy/harden/harden.sh <user>              # phase 1: everything except locking SSH
#   sudo deploy/harden/harden.sh <user> --lock-ssh   # phase 2: SSH key-only, port $SSH_PORT, no root
#
# Phase 2 refuses to run until <user> has logged in with an SSH key, so you
# cannot lock yourself out by running it too early. Guide: README.md here.
#
# Settings (environment variables):
#   SSH_PORT=223         SSH port after phase 2
#   SSH_PUBKEY="ssh-ed25519 AAAA..."   key to install for <user> (optional; see guide)
#   SWAP_SIZE=2G         swap file made when RAM < 4 GB and there is no swap
set -euo pipefail

SSH_PORT="${SSH_PORT:-223}"
SWAP_SIZE="${SWAP_SIZE:-2G}"
SSHD_DROPIN=/etc/ssh/sshd_config.d/00-hardening.conf

say()  { printf '\n\033[1m== %s\033[0m\n' "$*"; }
ok()   { printf '   ok: %s\n' "$*"; }
warn() { printf '   \033[33mwarning:\033[0m %s\n' "$*"; }
die()  { printf '\n\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

usage() { sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 1; }

[[ $# -ge 1 ]] || usage
ADMIN_USER="$1"; shift
LOCK_SSH=0
for arg in "$@"; do
  case "$arg" in
    --lock-ssh) LOCK_SSH=1 ;;
    *) usage ;;
  esac
done

[[ $EUID -eq 0 ]] || die "run with sudo (or as root)."
[[ "$ADMIN_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die "'$ADMIN_USER' is not a valid user name."
[[ "$ADMIN_USER" != root ]] || die "pick a user other than root."
[[ "$SSH_PORT" =~ ^[0-9]+$ ]] && (( SSH_PORT > 0 && SSH_PORT < 65536 )) || die "SSH_PORT must be a port number."
. /etc/os-release
[[ "${ID:-}" == ubuntu ]] || die "this script is for Ubuntu (found ${ID:-unknown})."
case "${VERSION_ID:-}" in 22.04|24.04|26.04) ;; *) warn "written for Ubuntu 22.04, 24.04 and 26.04; this is ${VERSION_ID:-unknown}." ;; esac

HOME_DIR=""
user_home() { getent passwd "$ADMIN_USER" | cut -d: -f6; }

# Restart sshd so it picks up a new port. Ubuntu 24.04 (and 22.10+) starts SSH
# from ssh.socket, whose port comes from sshd_config via a generator at
# daemon-reload; 22.04 runs ssh.service directly.
restart_ssh() {
  systemctl daemon-reload
  if systemctl is-enabled ssh.socket >/dev/null 2>&1; then
    systemctl restart ssh.socket
    systemctl try-restart ssh.service || true
  else
    systemctl restart ssh.service
  fi
}

# ---------------------------------------------------------------------------
if (( LOCK_SSH )); then
  say "Phase 2: lock SSH to keys only, port $SSH_PORT, no root"

  id "$ADMIN_USER" >/dev/null 2>&1 || die "user $ADMIN_USER does not exist; run phase 1 first."
  HOME_DIR="$(user_home)"
  [[ -s "$HOME_DIR/.ssh/authorized_keys" ]] || die "$HOME_DIR/.ssh/authorized_keys is empty."
  id -nG "$ADMIN_USER" | tr ' ' '\n' | grep -qx sudo || die "$ADMIN_USER is not in the sudo group."
  passwd -S "$ADMIN_USER" | awk '{print $2}' | grep -qx P \
    || die "$ADMIN_USER has no password, so sudo would not work. Run: passwd $ADMIN_USER"

  # Proof that key login works: sshd logs "Accepted publickey for <user>".
  if ! journalctl -q --no-pager -t sshd -t sshd-session -g "Accepted publickey for $ADMIN_USER " 2>/dev/null | grep -q .; then
    die "no SSH key login by $ADMIN_USER found in the logs.
   From your own computer, open a NEW terminal and log in with your key:
     ssh -i ~/.ssh/<key> $ADMIN_USER@<server>
   then run this again. (This check stops you locking yourself out.)"
  fi
  ok "$ADMIN_USER has logged in with an SSH key"

  ufw status | grep -qE "^${SSH_PORT}/tcp +ALLOW" || die "ufw does not allow ${SSH_PORT}/tcp yet; run phase 1 first."

  cat > "$SSHD_DROPIN.new" <<EOF
# Written by deploy/harden/harden.sh. The 00- prefix makes these win over
# later files (e.g. 50-cloud-init.conf): for sshd the first value read wins.
Port $SSH_PORT
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
AuthenticationMethods publickey
AllowUsers $ADMIN_USER
MaxAuthTries 3
LoginGraceTime 30
X11Forwarding no
EOF
  [[ -f "$SSHD_DROPIN" ]] && cp "$SSHD_DROPIN" "$SSHD_DROPIN.bak"
  mv "$SSHD_DROPIN.new" "$SSHD_DROPIN"
  if ! sshd -t; then
    if [[ -f "$SSHD_DROPIN.bak" ]]; then mv "$SSHD_DROPIN.bak" "$SSHD_DROPIN"; else rm -f "$SSHD_DROPIN"; fi
    die "sshd rejected the new config; put the old one back, nothing changed."
  fi
  rm -f "$SSHD_DROPIN.bak"

  eff="$(sshd -T 2>/dev/null)"
  for want in "port $SSH_PORT" "permitrootlogin no" "passwordauthentication no" "kbdinteractiveauthentication no"; do
    grep -qx "$want" <<<"$eff" || die "sshd's effective setting is not '$want' (another file overrides it?)."
  done
  restart_ssh
  sleep 1
  ss -tln | grep -qE "[:.]${SSH_PORT}\b" || die "sshd is not listening on $SSH_PORT. Fix from this session (it stays open)."
  ok "sshd listens on $SSH_PORT, keys only, root login off"

  # fail2ban must watch the new port.
  if [[ -f /etc/fail2ban/jail.d/sshd.local ]]; then
    sed -i "s/^port *=.*/port = $SSH_PORT/" /etc/fail2ban/jail.d/sshd.local
    systemctl restart fail2ban
  fi

  cat <<EOF

Done. KEEP THIS SESSION OPEN and, from a NEW terminal on your computer, check:
  ssh -p $SSH_PORT $ADMIN_USER@<server>     # works
  ssh -p $SSH_PORT root@<server>            # refused
If the new login fails, undo from this session:
  sudo rm $SSHD_DROPIN && sudo systemctl daemon-reload && sudo systemctl restart ssh.socket ssh
When it works, close the old port:
  sudo ufw delete allow 22/tcp
and close 22 (open $SSH_PORT) in your hosting provider's firewall, if it has one.
EOF
  exit 0
fi

# ---------------------------------------------------------------------------
say "Phase 1: packages, user, firewall, fail2ban, updates, time, swap, Docker"
export DEBIAN_FRONTEND=noninteractive

say "System updates"
apt-get update -q
apt-get -y -q -o Dpkg::Options::=--force-confold upgrade
apt-get -y -q install ca-certificates curl gnupg git ufw fail2ban unattended-upgrades apt-listchanges openssl
ok "packages up to date"

say "Admin user $ADMIN_USER"
if id "$ADMIN_USER" >/dev/null 2>&1; then
  ok "exists"
else
  adduser --disabled-password --gecos "" "$ADMIN_USER" >/dev/null
  ok "created"
fi
usermod -aG sudo "$ADMIN_USER"
HOME_DIR="$(user_home)"
install -d -m 700 -o "$ADMIN_USER" -g "$ADMIN_USER" "$HOME_DIR/.ssh"
AK="$HOME_DIR/.ssh/authorized_keys"
touch "$AK"
add_keys() { # add each key line from stdin that is not already there
  while IFS= read -r line; do
    [[ "$line" =~ ^(ssh-|ecdsa-|sk-) ]] || continue
    grep -qxF "$line" "$AK" || { echo "$line" >> "$AK"; ok "added key: ${line:0:40}..."; }
  done
}
[[ -n "${SSH_PUBKEY:-}" ]] && add_keys <<<"$SSH_PUBKEY"
# Keys you used to reach root / the provider's default user also work for $ADMIN_USER.
for src in /root/.ssh/authorized_keys ${SUDO_USER:+"$(getent passwd "$SUDO_USER" | cut -d: -f6)/.ssh/authorized_keys"}; do
  [[ -f "$src" && "$src" != "$AK" ]] && add_keys < "$src"
done
chown "$ADMIN_USER:$ADMIN_USER" "$AK"; chmod 600 "$AK"
if [[ -s "$AK" ]]; then
  ok "$(grep -c . "$AK") key(s) in $AK"
else
  warn "no SSH key for $ADMIN_USER yet. From your computer run:
     ssh-copy-id -i ~/.ssh/<key>.pub $ADMIN_USER@<server>"
fi
if ! passwd -S "$ADMIN_USER" | awk '{print $2}' | grep -qx P; then
  if [[ -t 0 ]]; then
    echo "   Set a password for $ADMIN_USER (sudo asks for it; SSH will not accept it):"
    passwd "$ADMIN_USER"
  else
    warn "$ADMIN_USER has no password; run: sudo passwd $ADMIN_USER"
  fi
fi

say "Firewall (ufw)"
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
# Allow both the current SSH port and the target port before enabling, so the
# session running this script never drops. Phase 2's output says when to close 22.
current_ports="$(sshd -T 2>/dev/null | awk '$1=="port"{print $2}')"
for p in $current_ports "$SSH_PORT"; do ufw allow "$p/tcp" comment ssh >/dev/null; done
ufw allow 80/tcp  comment http  >/dev/null
ufw allow 443/tcp comment https >/dev/null
ufw allow 443/udp comment http3 >/dev/null
ufw --force enable >/dev/null
ok "incoming allowed: ssh ($(echo $current_ports $SSH_PORT | tr ' ' '\n' | sort -un | paste -sd, -)), 80, 443"
echo "   Note: Docker writes its own iptables rules, so a port published in"
echo "   docker-compose.yml is open even if ufw does not list it. Only caddy"
echo "   publishes ports (80, 443). Keep it that way, or bind to 127.0.0.1."

say "fail2ban (SSH)"
cat > /etc/fail2ban/jail.d/sshd.local <<EOF
# Written by deploy/harden/harden.sh
[sshd]
enabled  = true
backend  = systemd
port = $(echo $current_ports $SSH_PORT | tr ' ' '\n' | sort -un | paste -sd, -)
maxretry = 5
findtime = 10m
bantime  = 1h
EOF
systemctl enable --now fail2ban >/dev/null 2>&1
systemctl restart fail2ban
ok "bans an IP for 1 hour after 5 failed SSH logins in 10 minutes"

say "Automatic security updates"
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
EOF
# Some images turn these back off in a later file (apt reads apt.conf.d in
# name order; the last file wins). If so, override from a file that sorts last.
apt_val() { local v=""; eval "$(apt-config shell v "$1" 2>/dev/null)"; echo "$v"; }
if [[ "$(apt_val APT::Periodic::Unattended-Upgrade)" != 1 || "$(apt_val APT::Periodic::Enable)" == 0 ]]; then
  culprit=$(grep -lE 'APT::Periodic::(Unattended-Upgrade|Enable)' /etc/apt/apt.conf.d/* 2>/dev/null | grep -v 20auto-upgrades | tr '\n' ' ')
  printf '%s\n' '// Written by dino-ums harden.sh: another file turned automatic updates off.' \
    'APT::Periodic::Enable "1";' 'APT::Periodic::Update-Package-Lists "1";' 'APT::Periodic::Unattended-Upgrade "1";' \
    > /etc/apt/apt.conf.d/99zz-ums-auto-upgrades
  warn "automatic updates were turned off by: ${culprit:-another apt setting}; overridden in /etc/apt/apt.conf.d/99zz-ums-auto-upgrades"
fi
systemctl enable --now unattended-upgrades apt-daily.timer apt-daily-upgrade.timer >/dev/null 2>&1
if [[ "$(apt_val APT::Periodic::Unattended-Upgrade)" == 1 ]]; then
  ok "security updates install daily; reboots stay manual (see guide)"
else
  warn "APT::Periodic::Unattended-Upgrade is still not 1; look in /etc/apt/apt.conf.d"
fi

say "Time sync"
timedatectl set-ntp true || warn "could not turn on NTP"
ok "$(timedatectl show -p NTPSynchronized --value 2>/dev/null | sed 's/yes/clock synchronised/;s/no/NTP on, not synchronised yet/')"

say "Swap"
mem_kb="$(awk '/MemTotal/{print $2}' /proc/meminfo)"
if swapon --noheadings | grep -q .; then
  ok "swap already on"
elif (( mem_kb < 4 * 1024 * 1024 )); then
  fallocate -l "$SWAP_SIZE" /swapfile
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  ok "made $SWAP_SIZE /swapfile (RAM is $((mem_kb / 1024)) MB)"
else
  ok "RAM is $((mem_kb / 1024)) MB; no swap needed"
fi
echo 'vm.swappiness=10' > /etc/sysctl.d/90-swappiness.conf
sysctl -q -p /etc/sysctl.d/90-swappiness.conf

say "Docker (official repository)"
if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${UBUNTU_CODENAME:-$VERSION_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -q
  apt-get -y -q install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
ok "$(docker --version)"
if [[ -f /etc/docker/daemon.json ]]; then
  grep -q '"log-opts"' /etc/docker/daemon.json && ok "daemon.json already sets log options" \
    || warn "/etc/docker/daemon.json exists; add log rotation to it by hand (see guide)."
else
  cat > /etc/docker/daemon.json <<'EOF'
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "20m", "max-file": "5" },
  "live-restore": true
}
EOF
  systemctl restart docker
  ok "container logs capped at 5 x 20 MB"
fi
systemctl enable --now docker containerd >/dev/null 2>&1
usermod -aG docker "$ADMIN_USER"
ok "$ADMIN_USER can run docker (log out and in again first)"

# If this repo was cloned as root and not deployed yet, hand it to the admin user
# so they can run gen-secrets.sh and docker compose without sudo.
repo="$(cd "$(dirname "$0")/../.." && pwd)"
if [[ -d "$repo/.git" && "$(stat -c %U "$repo")" == root && ! -e "$repo/deploy/.env" ]]; then
  chown -R "$ADMIN_USER:$ADMIN_USER" "$repo"
  ok "gave $repo to $ADMIN_USER"
fi

cat <<EOF

Phase 1 done. Next:
  1. From your computer, in a NEW terminal, log in with your key:
       ssh -i ~/.ssh/<key> $ADMIN_USER@<server>
     (add the key first with ssh-copy-id if the "Admin user" step warned).
  2. In that session run:
       sudo $repo/deploy/harden/harden.sh $ADMIN_USER --lock-ssh
EOF
