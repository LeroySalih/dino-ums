# Sourced by restore.sh and verify-backup.sh: gets the backup private key
# from a file (-k FILE) or by pasting, into $KEY. Never writes it to disk.

parse_key_arg() {
  KEY_FILE=""; ARGS=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      -k|--key) KEY_FILE="${2:?-k needs a file}"; shift 2 ;;
      *) ARGS+=("$1"); shift ;;
    esac
  done
}

# get_key <timestamp>: sets KEY if that backup is encrypted.
get_key() {
  KEY=""
  # Backup folders are readable by root only, so look from inside the container.
  if ! docker compose run --rm -T --no-deps --entrypoint sh backup -c "ls /backups/$1/*.age" </dev/null >/dev/null 2>&1; then
    echo "Note: this backup is not encrypted (made before encryption was turned on)."
    return 0
  fi
  if [[ -n "$KEY_FILE" ]]; then
    KEY=$(grep -E '^AGE-SECRET-KEY-' "$KEY_FILE" || true)
  else
    read -r -s -p "Paste your backup private key (AGE-SECRET-KEY-...) and press Enter: " KEY; echo
  fi
  [[ "$KEY" == AGE-SECRET-KEY-* ]] || { echo "That is not an age private key."; exit 1; }
}
