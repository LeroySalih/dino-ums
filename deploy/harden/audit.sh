#!/usr/bin/env bash
# Read-only security audit of the UMS server, from the inside. Changes nothing.
#
#   sudo /opt/dino-ums/deploy/harden/audit.sh            all checks
#   sudo /opt/dino-ums/deploy/harden/audit.sh --lynis    also run Lynis, if installed
#
# Prints PASS / WARN / FAIL / INFO per check and a summary. Exits 1 if any
# check FAILs, so it can run from cron. What each result means and what to do
# about it: README.md here, "Auditing the server".
#
# Settings (environment variables):
#   SSH_PORT=223        the SSH port harden.sh set
#   ADMIN_USER=leroy    the one user who should have SSH, sudo and docker
#   DEPLOY_DIR=...      the deploy/ folder (default: next to this script)
set -uo pipefail

SSH_PORT="${SSH_PORT:-223}"
ADMIN_USER="${ADMIN_USER:-${SUDO_USER:-}}"
DEPLOY_DIR="${DEPLOY_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
RUN_LYNIS=0
for arg in "$@"; do
  case "$arg" in
    --lynis) RUN_LYNIS=1 ;;
    -h|--help) sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done
[[ $EUID -eq 0 ]] || { echo "Run with sudo: it needs to read SSH, firewall and Docker settings." >&2; exit 2; }

if [[ -t 1 ]]; then B=$'\033[1m'; G=$'\033[32m'; Y=$'\033[33m'; R=$'\033[31m'; D=$'\033[2m'; N=$'\033[0m'; else B=; G=; Y=; R=; D=; N=; fi
NPASS=0; NWARN=0; NFAIL=0
section() { printf '\n%s== %s%s\n' "$B" "$*" "$N"; }
pass() { printf '  %sPASS%s  %s\n' "$G" "$N" "$*"; NPASS=$((NPASS + 1)); }
warn() { printf '  %sWARN%s  %s\n' "$Y" "$N" "$*"; NWARN=$((NWARN + 1)); }
fail() { printf '  %sFAIL%s  %s\n' "$R" "$N" "$*"; NFAIL=$((NFAIL + 1)); }
info() { printf '  %sINFO%s  %s\n' "$D" "$N" "$*"; }
have() { command -v "$1" >/dev/null 2>&1; }

# Reads KEY from deploy/.env without sourcing it.
env_get() { grep -E "^$1=" "$DEPLOY_DIR/.env" 2>/dev/null | tail -1 | cut -d= -f2- | sed 's/^["'\'']//; s/["'\'']$//'; }

printf '%sUMS server audit%s  %s  %s\n' "$B" "$N" "$(hostname)" "$(date -u +%Y-%m-%dT%H:%MZ)"
printf 'SSH port %s, admin user %s, deploy folder %s\n' "$SSH_PORT" "${ADMIN_USER:-?}" "$DEPLOY_DIR"

# --------------------------------------------------------------------------
section "System and updates"
. /etc/os-release 2>/dev/null
info "${PRETTY_NAME:-unknown OS}, kernel $(uname -r), up $(uptime -p 2>/dev/null | sed 's/^up //')"
if [[ -f /var/run/reboot-required ]]; then
  since=$(stat -c %y /var/run/reboot-required 2>/dev/null | cut -d. -f1)
  warn "reboot needed to finish updates (since $since): sudo reboot at a quiet time"
else
  pass "no reboot pending"
fi
# Effective values (apt reads apt.conf.d in name order; the last file wins).
apt_val() { local v=""; eval "$(apt-config shell v "$1" 2>/dev/null)"; echo "$v"; }
apt_src() { grep -lE "^[^/]*$1" /etc/apt/apt.conf /etc/apt/apt.conf.d/* 2>/dev/null | tr '\n' ' '; }
uu=$(apt_val APT::Periodic::Unattended-Upgrade); en=$(apt_val APT::Periodic::Enable)
if ! systemctl is-enabled --quiet unattended-upgrades 2>/dev/null; then
  fail "automatic security updates (unattended-upgrades) are off"
elif [[ "$en" == 0 ]]; then
  fail "APT::Periodic::Enable is 0, so no automatic updates run (set in: $(apt_src 'APT::Periodic::Enable'))"
elif [[ "$uu" != 1 ]]; then
  fail "APT::Periodic::Unattended-Upgrade is '${uu:-unset}', want 1 (files that set it: $(apt_src 'APT::Periodic::Unattended-Upgrade')). Re-run harden.sh phase 1, which now overrides it"
else
  pass "automatic security updates on"
fi
for t in apt-daily.timer apt-daily-upgrade.timer; do
  systemctl is-enabled --quiet "$t" 2>/dev/null || warn "$t is not enabled (it starts the daily updates)"
done
last=$(ls -t /var/log/unattended-upgrades/unattended-upgrades.log* 2>/dev/null | head -1)
if [[ -n "$last" ]]; then
  age_days=$(( ( $(date +%s) - $(stat -c %Y "$last") ) / 86400 ))
  if (( age_days > 3 )); then warn "unattended-upgrades last logged $age_days days ago"; else pass "unattended-upgrades ran in the last $age_days day(s)"; fi
fi
if [[ -x /usr/lib/update-notifier/apt-check ]]; then
  counts=$(/usr/lib/update-notifier/apt-check 2>&1)   # "<all>;<security>"
  sec=${counts#*;}; all=${counts%;*}
  if [[ "$sec" =~ ^[0-9]+$ ]]; then
    if (( sec > 0 )); then warn "$sec security update(s) waiting (of $all): they should install tonight, or sudo apt upgrade"
    else pass "no security updates waiting ($all other update(s))"; fi
  fi
fi
if timedatectl show -p NTPSynchronized --value 2>/dev/null | grep -q yes; then pass "clock synchronised (NTP)"; else warn "clock not NTP-synchronised"; fi
if have aa-status; then
  if aa-status --enabled 2>/dev/null; then pass "AppArmor on ($(aa-status 2>/dev/null | awk '/profiles are in enforce mode/ {print $1}') profiles enforcing)"; else warn "AppArmor is off"; fi
fi

# --------------------------------------------------------------------------
section "SSH"
if have sshd; then
  sshd_t=$(sshd -T 2>/dev/null)
  sv() { awk -v k="$1" '$1 == k { $1 = ""; sub(/^ /, ""); print; exit }' <<<"$sshd_t"; }
  ports=$(awk '$1 == "port" {print $2}' <<<"$sshd_t" | sort -u | tr '\n' ' ')
  if [[ "$ports" == "$SSH_PORT " ]]; then pass "SSH listens on port $SSH_PORT only"; else warn "SSH ports: ${ports:-none} (expected $SSH_PORT)"; fi
  [[ "$(sv permitrootlogin)" == "no" ]] && pass "root login refused" || fail "PermitRootLogin is '$(sv permitrootlogin)' (want no)"
  [[ "$(sv passwordauthentication)" == "no" ]] && pass "password login off" || fail "PasswordAuthentication is '$(sv passwordauthentication)' (want no)"
  [[ "$(sv kbdinteractiveauthentication)" == "no" ]] && pass "keyboard-interactive login off" || fail "KbdInteractiveAuthentication is '$(sv kbdinteractiveauthentication)' (want no)"
  [[ "$(sv permitemptypasswords)" == "no" ]] && pass "empty passwords refused" || fail "PermitEmptyPasswords is on"
  [[ "$(sv pubkeyauthentication)" == "yes" ]] && pass "key login on" || warn "PubkeyAuthentication is '$(sv pubkeyauthentication)'"
  allow=$(sv allowusers)
  if [[ -n "$allow" ]]; then pass "only these users may log in: $allow"; else warn "AllowUsers not set: any user with a key can log in"; fi
  [[ "$(sv x11forwarding)" == "no" ]] && pass "X11 forwarding off" || warn "X11Forwarding is on"
  mat=$(sv maxauthtries); [[ "${mat:-6}" -le 4 ]] && pass "MaxAuthTries $mat" || warn "MaxAuthTries ${mat:-6} (4 or fewer is better)"
else
  warn "sshd not found"
fi

# --------------------------------------------------------------------------
section "Users and keys"
uid0=$(awk -F: '$3 == 0 && $1 != "root" {print $1}' /etc/passwd | tr '\n' ' ')
[[ -z "$uid0" ]] && pass "root is the only UID 0 account" || fail "other UID 0 accounts: $uid0"
empty=$(awk -F: '($2 == "") {print $1}' /etc/shadow | tr '\n' ' ')
[[ -z "$empty" ]] && pass "no accounts with an empty password" || fail "accounts with an empty password: $empty"
root_pw=$(passwd -S root 2>/dev/null | awk '{print $2}')
[[ "$root_pw" == "L" || "$root_pw" == "NP" ]] && pass "root password locked" || warn "root has a usable password (sudo passwd -l root locks it)"
logins=$(awk -F: '$3 >= 1000 && $3 < 65534 && $7 !~ /(nologin|false)$/ {print $1}' /etc/passwd | tr '\n' ' ')
info "people with a login shell: ${logins:-none}"
for g in sudo admin docker; do
  members=$(getent group "$g" | cut -d: -f4 | tr ',' ' ')
  [[ -z "$members" ]] && continue
  extra=$(tr ' ' '\n' <<<"$members" | grep -vx "${ADMIN_USER:-}" | grep -v '^$' | tr '\n' ' ')
  if [[ -n "$extra" ]]; then warn "group $g also has: $extra(only ${ADMIN_USER:-the admin user} should)"; else pass "group $g: $members"; fi
done
nopw=$(grep -rhsE '^[^#].*NOPASSWD' /etc/sudoers /etc/sudoers.d/ 2>/dev/null | grep -v '^Defaults' || true)
[[ -z "$nopw" ]] && pass "sudo always asks for a password" || warn "sudo without password (NOPASSWD): $(head -1 <<<"$nopw")"
while IFS=: read -r user _ uid _ _ home _; do
  [[ "$uid" -eq 0 || ( "$uid" -ge 1000 && "$uid" -lt 65534 ) ]] || continue
  for f in "$home/.ssh/authorized_keys" "$home/.ssh/authorized_keys2"; do
    [[ -f "$f" ]] || continue
    n=$(grep -cE '^(ssh-|ecdsa-|sk-)' "$f")
    if [[ "$user" == root && "$n" -gt 0 ]]; then
      warn "root has $n SSH key(s) in $f (unused while root login is off; remove them if not needed)"
    else
      info "$user has $n SSH key(s):"
      ssh-keygen -lf "$f" 2>/dev/null | awk '{print "          " $1 " " $2 " " $NF}'
    fi
    weak=$(ssh-keygen -lf "$f" 2>/dev/null | awk '($NF == "(RSA)" && $1 < 3072) || $NF == "(DSA)"' | wc -l)
    (( weak > 0 )) && warn "$f has $weak weak key(s) (DSA or RSA under 3072 bits)"
    perm=$(stat -c %a "$f"); [[ "$perm" =~ ^[46]00$ ]] || warn "$f permissions are $perm (want 600)"
  done
done < /etc/passwd

# --------------------------------------------------------------------------
section "Firewall (ufw) and fail2ban"
if have ufw && ufw status 2>/dev/null | grep -q 'Status: active'; then
  pass "ufw on"
  verbose=$(ufw status verbose 2>/dev/null)
  grep -q 'Default: deny (incoming)' <<<"$verbose" && pass "incoming denied by default" || fail "ufw default for incoming is not deny"
  allowed=$(ufw status 2>/dev/null | awk '/ALLOW/ {print $1}' | sed 's/ (v6)//' | sort -u | tr '\n' ' ')
  info "allowed in: $allowed"
  unexpected=$(tr ' ' '\n' <<<"$allowed" | grep -v '^$' | grep -vxE "($SSH_PORT|80|443)(/tcp|/udp)?|OpenSSH" | tr '\n' ' ')
  [[ -z "$unexpected" ]] && pass "only SSH ($SSH_PORT), 80 and 443 allowed" || warn "also allowed: $unexpected"
  grep -qE '^22(/tcp)?\b' <<<"$(ufw status | awk '/ALLOW/ {print $1}')" && [[ "$SSH_PORT" != 22 ]] && warn "port 22 still allowed in ufw (sudo ufw delete allow 22/tcp)"
else
  fail "ufw firewall is off"
fi
if systemctl is-active --quiet fail2ban 2>/dev/null; then
  if fail2ban-client status sshd >/dev/null 2>&1; then
    f2b=$(fail2ban-client status sshd 2>/dev/null)
    banned=$(awk -F: '/Currently banned/ {gsub(/ /, "", $2); print $2}' <<<"$f2b")
    total=$(awk -F: '/Total banned/ {gsub(/ /, "", $2); print $2}' <<<"$f2b")
    pass "fail2ban guards SSH (${banned:-0} banned now, ${total:-0} since start)"
    jport=$(grep -hE '^\s*port\s*=' /etc/fail2ban/jail.d/*.local /etc/fail2ban/jail.local 2>/dev/null | tail -1 | cut -d= -f2 | tr -d ' ')
    if [[ ",$jport," == *",$SSH_PORT,"* ]]; then pass "fail2ban watches port $SSH_PORT"
    else warn "fail2ban sshd jail port is '${jport:-ssh (22)}' but SSH is on $SSH_PORT"; fi
  else
    fail "fail2ban runs but has no sshd jail"
  fi
else
  fail "fail2ban is not running"
fi

# --------------------------------------------------------------------------
section "Open ports"
# Listening on anything but loopback, excluding SSH, 80, 443 and DHCP.
if have ss; then
  open=$(ss -H -tulpn 2>/dev/null | awk '{print $1, $5, $7}' \
    | grep -vE ' (127\.[0-9.]+|\[?::1\]?|\[?::ffff:127\.[0-9.]+\]?)(%[a-z0-9]+)?:[0-9]+ ' \
    | awk -v p="$SSH_PORT" '{ n = split($2, a, ":"); port = a[n]; if (port != p && port != 80 && port != 443 && !($1 == "udp" && port == 68)) print }')
  if [[ -z "$open" ]]; then pass "nothing else listens on a public address"
  else while read -r l; do warn "also listening: $l"; done <<<"$open"; fi
else
  warn "ss not installed; cannot list listening ports"
fi

# --------------------------------------------------------------------------
section "Docker"
if have docker && docker info >/dev/null 2>&1; then
  dj=/etc/docker/daemon.json
  if [[ -f "$dj" ]]; then
    grep -q '"log-opts"' "$dj" && pass "container logs capped (daemon.json)" || warn "no log limits in $dj"
    grep -q '"live-restore" *: *true' "$dj" && info "live-restore on" || info "live-restore off (containers stop while Docker restarts; fine here)"
    grep -qE '"hosts"|tcp://' "$dj" && fail "Docker API set to listen on the network in $dj" || true
  else
    warn "no /etc/docker/daemon.json (no log limits)"
  fi
  if ss -H -tlnp 2>/dev/null | grep -q 'dockerd'; then fail "Docker API listens on a TCP port"; else pass "Docker API only on its local socket"; fi
  sock=$(stat -c '%a %U:%G' /var/run/docker.sock 2>/dev/null)
  [[ "$sock" == "660 root:docker" ]] && pass "docker.sock is 660 root:docker" || warn "docker.sock is $sock (want 660 root:docker)"
  info "Docker $(docker version -f '{{.Server.Version}}' 2>/dev/null); user namespaces $(docker info -f '{{.SecurityOptions}}' 2>/dev/null | grep -q userns && echo on || echo off)"

  # Published ports: only caddy, 80 and 443. Docker bypasses ufw for these.
  pub=$(docker ps --format '{{.Names}}\t{{.Ports}}' | awk -F'\t' '$2 ~ /->/')
  while IFS=$'\t' read -r name ports; do
    [[ -z "$name" ]] && continue
    bad=$(tr ',' '\n' <<<"$ports" | grep -- '->' | grep -vE '127\.0\.0\.1:|\[::1\]:' | grep -vE ':(80|443)->' || true)
    if [[ "$name" == *caddy* && -z "$bad" ]]; then pass "$name publishes only 80/443"
    elif [[ -n "$bad" ]]; then fail "$name publishes to the internet, past ufw: $(tr '\n' ' ' <<<"$bad")"
    else warn "$name publishes ports: $ports"; fi
  done <<<"$pub"

  for c in $(docker ps -q); do
    name=$(docker inspect -f '{{.Name}}' "$c" | sed 's#^/##')
    priv=$(docker inspect -f '{{.HostConfig.Privileged}}' "$c")
    net=$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$c")
    pid=$(docker inspect -f '{{.HostConfig.PidMode}}' "$c")
    caps=$(docker inspect -f '{{join .HostConfig.CapAdd " "}}' "$c")
    sockm=$(docker inspect -f '{{range .Mounts}}{{.Source}} {{end}}' "$c" | tr ' ' '\n' | grep -c 'docker.sock')
    user=$(docker inspect -f '{{.Config.User}}' "$c")
    procuser=$(docker top "$c" 2>/dev/null | awk 'NR > 1 {print $1}' | sort -u | tr '\n' ' ')
    probs=()
    [[ "$priv" == true ]] && probs+=("privileged")
    [[ "$net" == host ]] && probs+=("host network")
    [[ "$pid" == host ]] && probs+=("host PIDs")
    (( sockm > 0 )) && probs+=("Docker socket mounted")
    if (( ${#probs[@]} )); then fail "$name: ${probs[*]}"; else pass "$name: not privileged, own network, no Docker socket"; fi
    [[ -n "$caps" ]] && warn "$name adds capabilities: $caps"
    info "$name runs as ${procuser:-?}${user:+(image user $user)}"
  done
  health=$(docker ps --format '{{.Names}} {{.Status}}' | grep -E 'unhealthy|Restarting' || true)
  [[ -z "$health" ]] && pass "no container unhealthy or restarting" || while read -r l; do fail "$l"; done <<<"$health"
else
  warn "Docker not running or not installed"
fi

# --------------------------------------------------------------------------
section "Secrets and backups"
envf="$DEPLOY_DIR/.env"
if [[ -f "$envf" ]]; then
  perm=$(stat -c '%a %U' "$envf")
  [[ "${perm%% *}" == 600 ]] && pass ".env is 600 (${perm#* } only)" || fail ".env permissions are ${perm%% *} (chmod 600 $envf)"
  grep -qE '=change-me$' "$envf" && fail ".env still has change-me placeholder secrets" || pass ".env has no placeholder secrets"
  [[ -d "$DEPLOY_DIR/../.git" ]] && (cd "$DEPLOY_DIR/.." && git ls-files --error-unmatch deploy/.env >/dev/null 2>&1) && fail ".env is tracked by git"
  kcips=$(env_get KC_ADMIN_ALLOW_IPS)
  [[ -z "$kcips" || "$kcips" == "127.0.0.1/32" ]] && pass "Keycloak admin console closed to the internet" || warn "Keycloak admin console open to: $kcips (set back to 127.0.0.1/32 when done)"
  grep -q '^CADDY_GLOBAL_OPTIONS=.*local_certs' "$envf" && fail "CADDY_GLOBAL_OPTIONS=local_certs (self-signed) on a real server"
  [[ "$(env_get BACKUP_ALLOW_UNENCRYPTED)" == yes ]] && fail "BACKUP_ALLOW_UNENCRYPTED=yes: backups may be written unencrypted"
  recips=$(env_get BACKUP_AGE_RECIPIENTS)
  if [[ "$recips" == *age1* || "$recips" == *ssh-* ]]; then pass "backups encrypt to $(tr ',' '\n' <<<"$recips" | grep -c .) public key(s)"
  else fail "BACKUP_AGE_RECIPIENTS not set: backups are refused (or unencrypted)"; fi
else
  warn "no $envf"
fi

# Any age private key on this server defeats the encryption.
leak=$(grep -rlsIE --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=backups --exclude-dir=.cache 'AGE-SECRET-KEY-1[0-9A-Z]{50,}' \
        /opt /root /home /etc /tmp /srv 2>/dev/null | head -5)
[[ -z "$leak" ]] && pass "no backup private key (AGE-SECRET-KEY) found on this server" || fail "backup private key found on the server, remove it: $(tr '\n' ' ' <<<"$leak")"

bdir=$(env_get BACKUP_DIR); bdir=${bdir:-./backups}
[[ "$bdir" = /* ]] || bdir="$DEPLOY_DIR/${bdir#./}"
if [[ -d "$bdir" ]]; then
  dirs=$(find "$bdir" -mindepth 1 -maxdepth 1 -type d -name '20*Z' | sort)
  n=$(grep -c . <<<"$dirs")
  plain=$(find "$bdir" -mindepth 2 -maxdepth 2 -type f \( -name '*.dump' -o -name '*.tgz' \) | wc -l)
  encd=$(find "$bdir" -mindepth 2 -maxdepth 2 -type f -name '*.age' | wc -l)
  info "$n backup(s) in $bdir, $(du -sh "$bdir" 2>/dev/null | cut -f1)"
  (( plain == 0 )) && pass "no unencrypted backup files" || fail "$plain unencrypted backup file(s): run scripts/encrypt-old-backups.sh"
  (( encd > 0 )) || warn "no encrypted backups yet: run scripts/backup-now.sh"
  newest=$(tail -1 <<<"$dirs")
  if [[ -n "$newest" ]]; then
    hrs=$(( ( $(date +%s) - $(stat -c %Y "$newest") ) / 3600 ))
    (( hrs <= 26 )) && pass "newest backup $(basename "$newest") is ${hrs}h old" || fail "newest backup is ${hrs}h old"
  fi
  bad=$(find "$bdir" -mindepth 1 \( -perm -o=r -o -perm -g=r \) ! -name '.last-success' -path '*/20*Z*' | head -3)
  [[ -z "$bad" ]] && pass "backup files readable by root only" || warn "backup files readable by others: $(tr '\n' ' ' <<<"$bad")"
  [[ -n "$(env_get BACKUP_RSYNC_TARGET)" ]] && info "second copy to $(env_get BACKUP_RSYNC_TARGET | sed 's/^[^@]*@//')" || warn "backups exist on this server only (a lost server loses them too)"
else
  warn "no backup folder at $bdir"
fi
sk="$DEPLOY_DIR/backup/ssh/id_ed25519"
[[ -f "$sk" ]] && { p=$(stat -c %a "$sk"); [[ "$p" == 600 ]] && pass "backup SSH key is 600" || fail "$sk permissions are $p (want 600)"; }

# --------------------------------------------------------------------------
section "Disk and data at rest"
root_src=$(findmnt -no SOURCE / 2>/dev/null)
docker_root=$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)
if lsblk -no TYPE 2>/dev/null | grep -q crypt && lsblk -sno TYPE "$root_src" 2>/dev/null | grep -q crypt; then
  pass "root disk is encrypted (LUKS)"
else
  warn "disk not encrypted at rest: the database ($docker_root) is readable by anyone with the provider's storage. Backups are encrypted; ask the provider whether volumes are encrypted"
fi
swaps=$(swapon --show=NAME --noheadings 2>/dev/null | tr '\n' ' ')
[[ -n "$swaps" ]] && info "swap: $swaps(unencrypted swap can hold bits of memory, including secrets)"
use=$(df --output=pcent / | tail -1 | tr -dc 0-9)
(( use < 80 )) && pass "root disk ${use}% used" || warn "root disk ${use}% used"
ww=$(find "$DEPLOY_DIR/.." -xdev -path '*/node_modules' -prune -o -path '*/.git' -prune -o -perm -o+w ! -type l -print 2>/dev/null | head -3)
[[ -z "$ww" ]] && pass "no world-writable files in the repo" || warn "world-writable: $(tr '\n' ' ' <<<"$ww")"

# --------------------------------------------------------------------------
section "Kernel settings"
chk_sysctl() {
  local key="$1" want="$2" got
  got=$(sysctl -n "$key" 2>/dev/null) || return 0
  [[ "$got" == "$want" ]] && pass "$key = $got" || warn "$key = $got (want $want)"
}
chk_sysctl kernel.randomize_va_space 2
chk_sysctl net.ipv4.tcp_syncookies 1
chk_sysctl net.ipv4.conf.all.accept_redirects 0
chk_sysctl net.ipv4.conf.all.send_redirects 0
chk_sysctl net.ipv4.conf.all.accept_source_route 0
chk_sysctl kernel.kptr_restrict 1
chk_sysctl kernel.dmesg_restrict 1
chk_sysctl fs.protected_symlinks 1
chk_sysctl fs.protected_hardlinks 1
info "net.ipv4.ip_forward = $(sysctl -n net.ipv4.ip_forward 2>/dev/null) (Docker needs 1)"

# --------------------------------------------------------------------------
if (( RUN_LYNIS )); then
  section "Lynis"
  if have lynis; then
    lynis audit system --quick --no-colors > /tmp/ums-audit-lynis.txt 2>&1 || true
    idx=$(grep -m1 'Hardening index' /tmp/ums-audit-lynis.txt | grep -oE '[0-9]+' | head -1)
    info "Lynis hardening index: ${idx:-?} (full report: /tmp/ums-audit-lynis.txt, suggestions: grep -A1 Suggestion /var/log/lynis-report.dat)"
    grep -E '^\s+! ' /tmp/ums-audit-lynis.txt | head -10 | while read -r l; do warn "lynis: $l"; done
  else
    info "Lynis not installed. It is a read-only scanner: sudo apt install lynis, then run this again with --lynis"
  fi
fi

# --------------------------------------------------------------------------
printf '\n%sSummary:%s %s%d pass%s, %s%d warn%s, %s%d fail%s\n' "$B" "$N" "$G" "$NPASS" "$N" "$Y" "$NWARN" "$N" "$R" "$NFAIL" "$N"
(( NFAIL == 0 ))
