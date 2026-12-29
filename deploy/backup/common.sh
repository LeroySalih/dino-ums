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

# save_deleted: adds everyone UMS has deleted to /backups/deleted-people.csv
# (person id, when, why; ids only), and drops lines older than any backup kept.
# After a restore they are deleted again (GDPR rule 31, deploy/scripts/delete-again.sh).
save_deleted() {
  list="${DELETED_LIST:-/backups/deleted-people.csv}"   # DELETED_LIST: tests only
  days=$(( ${BACKUP_KEEP_DAYS:-14} + 2 ))
  since=$(psql -v ON_ERROR_STOP=1 -d ums -tAc "select to_char(now() at time zone 'UTC' - interval '$days days', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')") || return 1
  has=$(psql -v ON_ERROR_STOP=1 -d ums -tAc "select to_regclass('public.account_change') is not null") || return 1
  [ "$has" = t ] || return 0
  psql -v ON_ERROR_STOP=1 -d ums -c "copy (select person_id, to_char(occurred_at at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"'), reason
    from account_change where change = 'removed' order by id) to stdout with (format csv)" > "$list.new" || return 1
  if [ -f "$list" ]; then cat "$list" >> "$list.new" || return 1; fi
  sort -u "$list.new" | awk -F, -v since="$since" '$2 >= since' > "$list.tmp" || return 1
  mv "$list.tmp" "$list" && rm -f "$list.new"
}
