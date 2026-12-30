#!/bin/sh
# Shared by the backup scripts. Sourced, not run.

# Writes the public keys in BACKUP_AGE_RECIPIENTS to $1, one per line.
# Keys are "age1..." or "ssh-ed25519 AAAA..." (optionally with a comment),
# separated by commas or new lines. Returns 1 if none are set, 2 if one is
# not a public key.
write_recipients() {
  out="$1"
  : > "$out"
  [ -n "${BACKUP_AGE_RECIPIENTS:-}" ] || return 1
  if printf '%s' "$BACKUP_AGE_RECIPIENTS" | grep -qi 'AGE-SECRET-KEY\|PRIVATE KEY'; then
    echo "backup: BACKUP_AGE_RECIPIENTS holds a PRIVATE key. Remove it from the server now; put only the public key (age1...) in .env." >&2
    return 2
  fi
  printf '%s\n' "$BACKUP_AGE_RECIPIENTS" | tr ',' '\n' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | grep -v '^$' > "$out" || true
  # age1 keys may be listed with spaces between them too.
  if ! grep -q '^ssh-' "$out"; then
    tr -s ' \t' '\n' < "$out" | grep -v '^$' > "$out.tmp"; mv "$out.tmp" "$out"
  fi
  bad=$(grep -Ev '^(age1[0-9a-z]{50,}|ssh-(ed25519|rsa) [A-Za-z0-9+/=]+( .*)?)$' "$out" | head -1 || true)
  if [ -n "$bad" ]; then
    echo "backup: BACKUP_AGE_RECIPIENTS has something that is not a public key: $(printf '%s' "$bad" | cut -c1-24)..." >&2
    return 2
  fi
  [ -s "$out" ]
}

# Saves an age private key read from stdin (pasted) to a file in memory
# (/dev/shm), and prints its path. The caller deletes it.
read_identity() {
  key=/dev/shm/ums-backup-identity.$$
  ( umask 077; cat > "$key" )
  if ! grep -q 'AGE-SECRET-KEY-\|PRIVATE KEY' "$key"; then
    rm -f "${key:?}"
    echo "restore: that is not an age private key (AGE-SECRET-KEY-...)." >&2
    return 1
  fi
  echo "$key"
}

# Writes one backup file's contents to stdout: decrypted if it is <name>.age,
# as-is for old unencrypted backups.
open_file() {
  dir="$1"; name="$2"; identity="$3"
  if [ -f "$dir/$name.age" ]; then
    [ -n "$identity" ] || { echo "restore: $dir is encrypted; a private key is needed." >&2; return 1; }
    age --decrypt -i "$identity" "$dir/$name.age"
  elif [ -f "$dir/$name" ]; then
    cat "$dir/$name"
  else
    echo "restore: $dir has no $name" >&2; return 1
  fi
}

# sealed_fields <database>: every field UMS keeps encrypted (testbed/ums/src/fieldcrypt.js), as "person id, field,
# encrypted value" with tabs between. Nothing from a backup made before UMS had them. A new kind of encrypted field
# goes in here too (test/check-field-key.test.js in testbed/ums fails until it does).
sealed_fields() {
  if [ "$(psql -v ON_ERROR_STOP=1 -d "$1" -tAc "select to_regclass('public.pupil_detail') is not null")" = t ]; then
    psql -v ON_ERROR_STOP=1 -d "$1" -c "copy (select d.person_id, d.field_key, d.value from pupil_detail d join pupil_field f on f.key = d.field_key where f.encrypted) to stdout" || return 1
  fi
  if [ "$(psql -v ON_ERROR_STOP=1 -d "$1" -tAc "select to_regclass('public.parent_contact') is not null")" = t ]; then
    psql -v ON_ERROR_STOP=1 -d "$1" -c "copy (select pupil_person_id, 'parent_email:' || box, email_sealed from parent_contact) to stdout" || return 1
  fi
}

# contents: how many people UMS has and how many logins Keycloak has, "300 310". Fails while either has no tables: a new
# server that isn't set up yet, or one that is waiting for its restore.
contents() {
  [ "$(psql -X -d ums -tAc "select to_regclass('public.person') is not null" 2>/dev/null)" = t ] || return 1
  [ "$(psql -X -d keycloak -tAc "select to_regclass('public.user_entity') is not null" 2>/dev/null)" = t ] || return 1
  p=$(psql -X -d ums -tAc "select count(*) from person") && k=$(psql -X -d keycloak -tAc "select count(*) from user_entity") && echo "$p $k"
}

# A restore replaces the databases, so no backup is made meanwhile: it would hold half of them. Each waits for the other.
# Either holds until the script that calls it ends. The wait is counted in turns of 5 seconds.
wait_lock() { # -x or -s, the most turns, what to say when it has to wait
  exec 7>>/backups/.restoring; n=0
  until flock -n "$1" 7; do
    [ "$n" -gt 0 ] || echo "$3" >&2
    n=$((n + 1)); [ "$n" -le "$2" ] || return 1; sleep 5
  done
}
no_backups_now() { wait_lock -x "${BACKUP_WAIT:-240}" "restore: a backup is being made; waiting for it, 20 minutes at most"; }
no_restore_now() { wait_lock -s "${RESTORE_WAIT:-720}" "backup: a restore is running; waiting for it, an hour at most"; }

# save_deleted: adds everyone UMS has deleted to /backups/deleted-people.csv
# (person id, when, why; ids only), and drops lines older than any backup kept.
# After a restore they are deleted again (GDPR rule 31, deploy/scripts/delete-again.sh).
# While backups fail, the last good one gets older than usual: the list then goes back as far as it does.
save_deleted() {
  list="${DELETED_LIST:-/backups/deleted-people.csv}"   # DELETED_LIST: tests only
  days=$(( ${BACKUP_KEEP_DAYS:-14} + 2 ))
  since=$(psql -v ON_ERROR_STOP=1 -d ums -tAc "select to_char(now() at time zone 'UTC' - interval '$days days', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')") || return 1
  oldest=$(backups | tail -1 | sed 's/^\(....\)\(..\)\(..\)T\(..\)\(..\)\(..\)Z$/\1-\2-\3T\4:\5:\6/')
  if [ -n "$oldest" ] && expr "$oldest" '<' "$since" >/dev/null; then since="$oldest"; fi
  has=$(psql -v ON_ERROR_STOP=1 -d ums -tAc "select to_regclass('public.account_change') is not null") || return 1
  [ "$has" = t ] || return 0
  psql -v ON_ERROR_STOP=1 -d ums -c "copy (select person_id, to_char(occurred_at at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"'), reason
    from account_change where change = 'removed' order by id) to stdout with (format csv)" > "$list.new" || return 1
  if [ -f "$list" ]; then cat "$list" >> "$list.new" || return 1; fi
  sort -u "$list.new" | awk -F, -v since="$since" '$2 >= since' > "$list.tmp" || return 1
  mv "$list.tmp" "$list" && rm -f "$list.new"
}

# The finished backups here, newest first (one being made is called .partial-...).
backups() { ls -1 "${BACKUPS:-/backups}" 2>/dev/null | grep -E '^20[0-9]{6}T[0-9]{6}Z$' | sort -r || true; }   # BACKUPS: tests only

# whole <folder>: whether a backup is all there: its three files, none empty, exactly as they were written.
whole() {
  [ -s "$1/SHA256SUMS" ] || return 1
  for f in keycloak.dump ums.dump ums-data.tgz; do
    if [ -s "$1/$f.age" ]; then n="$f.age"; elif [ -s "$1/$f" ]; then n="$f"; else return 1; fi
    grep -qE "^[0-9a-f]{64} [ *]$n\$" "$1/SHA256SUMS" || return 1
  done
  (cd "$1" && sha256sum -c SHA256SUMS >/dev/null 2>&1)
}

# Prints the newest whole backup's name, or nothing.
newest_whole() { for b in $(backups); do if whole "${BACKUPS:-/backups}/$b"; then echo "$b"; return 0; fi; done; }

# prune: no backup gets older than BACKUP_KEEP_DAYS, because deleted data must have left every backup by then
# (GDPR rules 9 and 13). Runs every hour (prune.sh) and after each backup, a failed one too, and deletes a backup in
# the last three hours before its limit: so a night's backup stays until the evening of day 13, and one made
# by hand at any time of day is gone in time too. A backup's age is the time in its name, when it was
# begun: a folder's own date changes when it is copied or encrypted later. The newest whole one always stays, however
# old, until there is a new good one (Leroy, 30 December 2026); with no whole one at all nothing is
# deleted. While a backup is being restored or tested (in_use) it waits for the next hour.
prune() { ( flock -n -x 9 || { echo "backup: a backup is in use, so old ones are removed later"; exit 0; }; prune_now ) 9>>"${BACKUPS:-/backups}/.lock"; }
in_use() { exec 8>>"${BACKUPS:-/backups}/.lock"; flock -s 8; }   # until the script that calls it ends
prune_now() {
  find "${BACKUPS:-/backups}" -mindepth 1 -maxdepth 1 -type d -name '.partial-*' -mmin +1440 -exec rm -rf {} \;
  before=$(( ${PRUNE_NOW:-$(date +%s)} - (${BACKUP_KEEP_DAYS:-14} * 24 - 3) * 3600 )); old=""   # PRUNE_NOW: tests only
  for b in $(backups); do
    made=$(date -u -d "$(echo "$b" | sed 's/^\(....\)\(..\)\(..\)T\(..\)\(..\)\(..\)Z$/\1-\2-\3 \4:\5:\6/')" +%s) || continue
    if [ "$made" -le "$before" ]; then old="$old $b"; fi
  done
  [ -n "$old" ] || return 0
  keep=$(newest_whole)
  if [ -z "$keep" ]; then echo "backup: WARNING: no whole backup here, so none is removed" >&2; return 0; fi
  for b in $old; do
    [ "$b" != "$keep" ] || continue
    [ -z "${BACKUP_RSYNC_TARGET:-}" ] || : > "${BACKUPS:-/backups}/.copy-to-do"   # it must leave the second copy too
    echo "backup: removing old $b"; rm -rf "${BACKUPS:-/backups}/${b:?}"
  done
}

# Brings the optional second copy up to date, e.g. user@backup.example.sa:/srv/ums-backups: adds what is new, and
# removes what is gone here because of its age. One of the last 12 days stays there whatever happened here, and without
# a whole backup here nothing is touched, so losing the backups on this server never empties the second copy.
# .copy-to-do says that one was removed here but not there yet: prune.sh tries every hour until it works.
copy_away() {
  [ -n "${BACKUP_RSYNC_TARGET:-}" ] || return 0
  if [ -z "$(newest_whole)" ]; then echo "backup: WARNING: no whole backup here, so the second copy is left as it is" >&2; return 0; fi
  set -- --exclude '.partial-*' --exclude .lock --exclude .restoring --exclude .copy-to-do; d=0
  while [ "$d" -le $(( ${BACKUP_KEEP_DAYS:-14} - 2 )) ]; do   # P: protected from --delete
    set -- "$@" --filter "P /$(date -u -d "@$(( ${PRUNE_NOW:-$(date +%s)} - d * 86400 ))" +%Y%m%d)T*"; d=$((d + 1))
  done
  rsync -a --delete "$@" -e "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes" "${BACKUPS:-/backups}/" "$BACKUP_RSYNC_TARGET/" || return 1
  rm -f "${BACKUPS:-/backups}/.copy-to-do"; echo "backup: copied to $BACKUP_RSYNC_TARGET"
}

# urgent <text> [title]: an urgent alert to Leroy's phone, through our own ntfy (UMS_NTFY_*, as UMS itself uses).
urgent() {
  if [ -z "${UMS_NTFY_URL:-}" ] || [ -z "${UMS_NTFY_TOPIC:-}" ] || [ -z "${UMS_NTFY_TOKEN:-}" ]; then
    echo "backup: WARNING: no phone alert sent: UMS_NTFY_URL, UMS_NTFY_TOPIC and UMS_NTFY_TOKEN are not all set" >&2; return 0
  fi
  # The token goes in on standard input, so no list of running programs shows it. Never the public ntfy (rule 26).
  case "$UMS_NTFY_URL" in *://ntfy.sh*|*.ntfy.sh*) echo "backup: WARNING: no phone alert sent: UMS_NTFY_URL is the public ntfy server" >&2; return 0 ;; esac
  printf 'header = "Authorization: Bearer %s"\n' "$UMS_NTFY_TOKEN" | curl -sS -f -m 20 --retry 3 --retry-connrefused -o /dev/null -K - -H 'Content-Type: application/json' \
    -d "{\"topic\":\"$UMS_NTFY_TOPIC\",\"title\":\"${2:-UMS backup FAILED}\",\"priority\":5,\"tags\":[\"rotating_light\"],\"message\":\"$1\"}" "$UMS_NTFY_URL" \
    && echo "backup: urgent phone alert sent" || echo "backup: WARNING: the phone alert could not be sent" >&2
}
