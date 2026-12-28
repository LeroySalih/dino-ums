#!/usr/bin/env bash
# Keeps this server's logs for 30 days at most, as the UK privacy statement promises for logs with IP
# addresses. Installs trim-logs.py (what it covers is listed there) to run every day at 04:10, and
# runs it once now. Nothing restarts. Safe to run again, and needed again after trim-logs.py changes.
#
#   sudo /opt/dino-ums/deploy/uk/limit-logs.sh         set it up
#   sudo /opt/dino-ums/deploy/uk/limit-logs.sh check   change nothing; show how old each log is
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
TOOL="${TOOL:-/usr/local/sbin/dino-trim-logs}"     # a copy only root can change: it runs as root
UNITS="${UNITS:-/etc/systemd/system}"

[[ $EUID -eq 0 ]] || { echo "run with sudo." >&2; exit 1; }
case "${1:-}" in
  check) exec python3 "$here/trim-logs.py" check ;;
  "") ;;
  *) echo "unknown option $1 (only: check)." >&2; exit 1 ;;
esac

install -o root -g root -m 755 "$here/trim-logs.py" "$TOOL"
cat > "$UNITS/dino-trim-logs.service" <<UNIT
# Written by deploy/uk/limit-logs.sh.
[Unit]
Description=Delete log lines older than 30 days (UK privacy statement)

[Service]
Type=oneshot
ExecStart=$TOOL
UNIT
cat > "$UNITS/dino-trim-logs.timer" <<'UNIT'
# Written by deploy/uk/limit-logs.sh.
[Unit]
Description=Delete log lines older than 30 days, every day

[Timer]
OnCalendar=*-*-* 04:10
Persistent=true

[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now dino-trim-logs.timer
"$TOOL"
echo "Set up: runs every day at 04:10. See the last run: systemctl status dino-trim-logs"
