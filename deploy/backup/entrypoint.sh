#!/bin/sh
# Schedules backup.sh with busybox crond. Runs one backup at start if there
# has been none in the last 24 hours.
set -eu
. /usr/local/bin/common.sh
if [ -d /root/.ssh-mounted ]; then
  mkdir -p /root/.ssh && cp /root/.ssh-mounted/* /root/.ssh/ 2>/dev/null || true
  chmod 700 /root/.ssh && chmod 600 /root/.ssh/* 2>/dev/null || true
fi
if write_recipients /tmp/backup-recipients 2>/dev/null; then
  enc="encrypted to $(wc -l < /tmp/backup-recipients) key(s)"
elif [ -z "${BACKUP_AGE_RECIPIENTS:-}" ] && [ "${BACKUP_ALLOW_UNENCRYPTED:-}" = "yes" ]; then
  enc="UNENCRYPTED (BACKUP_ALLOW_UNENCRYPTED=yes)"
else
  enc="NOT RUNNING: BACKUP_AGE_RECIPIENTS is missing or wrong"
fi
# On a server set up before December 2026, the same as postgres/init.sh does on a new one: no failed query of Keycloak or
# UMS in Postgres's log, which could hold a value. Here because this container is Postgres's own login and starts with every
# release, before Keycloak and UMS connect. Safe every time; if it fails, backups go on.
for _ in $(seq 30); do pg_isready -q && break; sleep 2; done
psql -X -q -v ON_ERROR_STOP=1 -d postgres -c "alter role keycloak set log_min_messages = 'log'" -c "alter role ums set log_min_messages = 'log'" \
  || echo "backup: WARNING: Postgres's log may still hold values from failed queries" >&2
# Also as init.sh does: without it UMS can't apply migration 066 and doesn't start. It tries again until this is done.
psql -X -q -v ON_ERROR_STOP=1 -d postgres -c "grant set on parameter ums.viewer to ums" \
  || echo "backup: WARNING: UMS's login may not set ums.viewer, so migration 066 fails" >&2
echo "${BACKUP_SCHEDULE} /usr/local/bin/backup.sh > /proc/1/fd/1 2>&1" > /etc/crontabs/root
echo "7 * * * * /usr/local/bin/prune.sh > /proc/1/fd/1 2>&1" >> /etc/crontabs/root
/usr/local/bin/prune.sh || echo "backup: WARNING: old backups were not removed" >&2   # this container may have been off for days
echo "backup: schedule '${BACKUP_SCHEDULE}' (${TZ:-UTC}), keep ${BACKUP_KEEP_DAYS} days, target ${BACKUP_RSYNC_TARGET:-this server only}, $enc"
if [ -z "$(find /backups/.last-success -mmin -1440 2>/dev/null)" ]; then
  until pg_isready -q; do sleep 2; done
  /usr/local/bin/backup.sh || echo "backup: first backup failed; will retry on schedule"
fi
exec crond -f -l 6
