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
