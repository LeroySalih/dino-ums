#!/bin/sh
# Schedules backup.sh with busybox crond. Runs one backup at start if there
# has been none in the last 24 hours.
set -eu
if [ -d /root/.ssh-mounted ]; then
  mkdir -p /root/.ssh && cp /root/.ssh-mounted/* /root/.ssh/ 2>/dev/null || true
  chmod 700 /root/.ssh && chmod 600 /root/.ssh/* 2>/dev/null || true
fi
echo "${BACKUP_SCHEDULE} /usr/local/bin/backup.sh > /proc/1/fd/1 2>&1" > /etc/crontabs/root
echo "backup: schedule '${BACKUP_SCHEDULE}' (${TZ:-UTC}), keep ${BACKUP_KEEP_DAYS} days, target ${BACKUP_RSYNC_TARGET:-this server only}"
if [ -z "$(find /backups/.last-success -mmin -1440 2>/dev/null)" ]; then
  until pg_isready -q; do sleep 2; done
  /usr/local/bin/backup.sh || echo "backup: first backup failed; will retry on schedule"
fi
exec crond -f -l 6
