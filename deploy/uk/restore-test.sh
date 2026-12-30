#!/usr/bin/env bash
# Tests, for scripts/release-test.sh, three promises of the off-server copy:
#   1. amazon-setup.sh: a copy can't be deleted early, and is gone within 14 days
#   2. restore-server.sh --practice: a practice server's containers can't reach the internet. This
#      changes the machine's firewall for a moment, so it runs only on GitHub (or with BLOCK_TEST=1)
#   3. restore-server.sh: the apps' backup tool gets the private key on standard input, and it goes nowhere else
set -euo pipefail
cd "$(dirname "$0")"
t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

# --- 1. A stand-in for Amazon's command line that keeps what it is told
mkdir "$t/bin"
cat > "$t/bin/aws" <<'EOF'
#!/usr/bin/env bash
case "$1 $2" in
  "sts get-caller-identity") echo 123456789012 ;;
  "s3api get-bucket-location") echo eu-west-2 ;;
  "s3api put-object-lock-configuration") echo "${@: -1}" > "$OUT/lock.json" ;;
  "s3api put-bucket-lifecycle-configuration") echo "${@: -1}" > "$OUT/lifecycle.json" ;;
  "iam create-access-key") printf 'AKIATEST\tsecret\n' ;;
esac
EOF
chmod +x "$t/bin/aws"
OUT="$t" PATH="$t/bin:$PATH" bash ./amazon-setup.sh >/dev/null
num() { grep -oE "\"$2\":[0-9]+" "$t/$1.json" | grep -oE '[0-9]+' | head -n 1; }
grep -q '"Mode":"COMPLIANCE"' "$t/lock.json" || fail "copies are not locked against everyone"
lock="$(num lock Days)" hide="$(num lifecycle Days)" old="$(num lifecycle NoncurrentDays)"
# Each step is rounded up to the next midnight; the version is hidden some time during that day.
gone=$(( (hide + 1) + (old + 1) ))
(( lock >= 12 )) || fail "copies are locked for only $lock days"
(( gone > lock )) || fail "Amazon would try to delete a copy on day $gone, while it is locked ($lock days)"
(( gone <= 13 )) || fail "a copy would be deleted on day $gone: that leaves no day to spare before 14"
echo "   a copy is locked for $lock days and deleted from the start of day $gone"

# --- 3. The backup key for the apps: restore-server.sh's own lines, with stand-ins for sudo and the backup tool
mkdir "$t/agent" "$t/work"
cat > "$t/bin/sudo" <<'EOF'
#!/usr/bin/env bash
shift 2; exec "$@"
EOF
cat > "$t/agent/dino-backup.mjs" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" > "$OUT/args"; for p in /proc/[0-9]*; do tr '\0' ' ' < "$p/cmdline"; echo; tr '\0' '\n' < "$p/environ"; done > "$OUT/seen" 2>/dev/null
cat > "$OUT/stdin"; echo "restoring" >&2
EOF
chmod +x "$t/bin/sudo" "$t/agent/dino-backup.mjs"
key="AGE-SECRET-KEY-1$(printf 'MADEUP%.0s' {1..9})QQQQ"
{ echo 'set -euo pipefail; die() { echo "$*" >&2; exit 1; }; ok() { echo "ok $*"; }; warn() { echo "warn $*"; }'
  awk '/^ask_key\(\) \{$/,/^}$/' restore-server.sh; grep '^app_key() ' restore-server.sh; echo 'ask_key'
  grep -A1 'dino-backup.mjs" restore "\$name"' restore-server.sh; } > "$t/key.sh"
try() { OUT="$t" keyfile="$t/keyfile" node=bash AGENT="$t/agent" WORK="$t/work" name=made-up id=20261230T023000Z PATH="$t/bin:$PATH" bash "$t/key.sh" <<<"$1" > "$t/said" 2>&1; }
try "$key" || { cat "$t/said"; fail "the apps' part of restore-server.sh"; }
[[ "$(cat "$t/stdin")" == "{\"key\":\"$key\"}" ]] || fail "the backup tool does not get the key as it reads it"
[[ "$(cat "$t/args")" == "restore made-up 20261230T023000Z" ]] || fail "the backup tool gets other arguments"
grep -q "ok made-up" "$t/said" || fail "a good restore is not reported"
if grep -rlF "$key" "$t/said" "$t/args" "$t/seen" "$t/work"; then fail "the key is in a log, an argument or the environment"; fi
for wrong in "$key$key" "$key $key" "" "not a key" "age1public"; do
  rm -f "$t/stdin"
  if try "$wrong"; then fail "takes something that is not one private key"; fi
  [[ ! -e "$t/stdin" ]] || fail "restores with something that is not one private key"
done
echo "   the apps' backups get the private key on standard input only, and only one key is taken"

# --- 2. The practice block, exactly as restore-server.sh writes it
awk '/dino-practice-block <<.EOF.$/{on=1; next} on && /^EOF$/{exit} on' restore-server.sh > "$t/block"
grep -q DOCKER-USER "$t/block" || fail "the block was not found in restore-server.sh"
if [[ -z "${CI:-}${BLOCK_TEST:-}" ]]; then echo "   the practice block was not tested here (it changes the firewall)"; exit 0; fi
root=(); [[ $EUID -eq 0 ]] || root=(sudo -n)
net="restore-test-$$" image="${PROBE_IMAGE:-postgres:16-alpine}"
undo() {
  for i in iptables ip6tables; do "${root[@]}" $i -D DOCKER-USER -i br-+ ! -o br-+ -m conntrack --ctstate NEW -j DROP 2>/dev/null || true; done
  docker rm -f "$net" >/dev/null 2>&1 || true; docker network rm "$net" >/dev/null 2>&1 || true; rm -rf "$t"
}
trap undo EXIT
docker network create "$net" >/dev/null
docker run -d --name "$net" --network "$net" --entrypoint nc "$image" -lk -p 8000 -e true >/dev/null
reach() { docker run --rm --network "$net" --entrypoint nc "$image" -z -w 5 "$@" >/dev/null 2>&1; }
reach 1.1.1.1 443 || fail "this machine has no internet, so the block can't be tested"
"${root[@]}" sh "$t/block"; "${root[@]}" sh "$t/block"
! reach 1.1.1.1 443 || fail "a container on a practice server can reach the internet"
reach "$net" 8000 || fail "containers on a practice server can't reach each other"
echo "   a practice server's containers reach each other, but not the internet"
