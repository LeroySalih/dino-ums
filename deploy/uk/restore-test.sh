#!/usr/bin/env bash
# Tests, for scripts/release-test.sh, three promises of the off-server copy:
#   1. amazon-setup.sh: a copy can't be deleted early, and is gone within 14 days
#   2. restore-server.sh --practice: a practice server's containers can't reach the internet. This
#      changes the machine's firewall for a moment, so it runs only on GitHub (or with BLOCK_TEST=1)
#   3. restore-server.sh: the apps' backup tool gets the private key on standard input, and it goes nowhere else.
#      A reason it gives is shown without the key or a password, and an app's database is made from its .env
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
# 3-offsite.sh tells the dashboard when a copy is surely gone: late enough, written once, an older number corrected.
off="$t/offsite.env"; { echo "CONF='$t' FILE='$off'"; awk '/^DELETED_AFTER=/,/^fi$/' 3-offsite.sh; } > "$t/days.sh"
for before in "" "OFFSITE_DELETED_AFTER_DAYS=13" $'OFFSITE_DELETED_AFTER_DAYS=13\nOFFSITE_DELETED_AFTER_DAYS=99'; do
  printf 'S3_BUCKET=made-up\n%s\nS3_SECRET=made-up-secret' "$before" > "$off"
  bash -euo pipefail "$t/days.sh"; once="$(cat "$off")"; bash -euo pipefail "$t/days.sh"
  [[ "$(cat "$off")" == "$once" && "$(grep -c OFFSITE_DELETED "$off")" == 1 && "$(stat -c %a "$off")" == 600 ]] || fail "3-offsite.sh does not keep one line, root only"
  grep -qx "S3_BUCKET=made-up" "$off" && grep -qx "S3_SECRET=made-up-secret" "$off" || fail "3-offsite.sh loses a setting"
done
days="$(sed -n 's/^OFFSITE_DELETED_AFTER_DAYS=//p' "$off")"
(( days >= gone + 2 && days >= 18 )) || fail "3-offsite.sh says copies are gone after $days days: too early (18 also covers copies sent under the first, 14-day set-up)"
echo "   the dashboard is told that a copy is gone after $days days"

# --- 3. The backup key for the apps: restore-server.sh's own lines, with stand-ins for sudo and the backup tool
mkdir "$t/agent" "$t/work"
cat > "$t/bin/sudo" <<'EOF'
#!/usr/bin/env bash
shift 2; exec "$@"
EOF
cat > "$t/agent/dino-backup.mjs" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" > "$OUT/args"; for p in /proc/[0-9]*; do tr '\0' ' ' < "$p/cmdline"; echo; tr '\0' '\n' < "$p/environ"; done > "$OUT/seen" 2>/dev/null
cat > "$OUT/stdin"; echo "restoring" >&2; echo progress
if [[ -s "$OUT/answer" ]]; then cat "$OUT/answer"; exit 1; fi; echo '{"ok":true}'
EOF
chmod +x "$t/bin/sudo" "$t/agent/dino-backup.mjs"
key="AGE-SECRET-KEY-1$(printf 'MADEUP%.0s' {1..9})QQQQ"
{ echo 'set -euo pipefail; die() { echo "$*" >&2; exit 1; }; ok() { echo "ok $*"; }; warn() { echo "warn $*"; }'
  awk '/^ask_key\(\) \{$/,/^}$/' restore-server.sh; grep '^app_key() ' restore-server.sh; echo 'ask_key'
  awk '/^app_restore\(\) \{/,/^}$/' restore-server.sh; grep -A1 'reason="$(app_restore ' restore-server.sh; } > "$t/key.sh"
try() { OUT="$t" keyfile="$t/keyfile" node=bash AGENT="$t/agent" WORK="$t/work" name=made-up id=20261230T023000Z dir="$t/app" PATH="$t/bin:$PATH" bash "$t/key.sh" <<<"$1" > "$t/said" 2>&1; }
try "$key" || { cat "$t/said"; fail "the apps' part of restore-server.sh"; }
[[ "$(cat "$t/stdin")" == "{\"key\":\"$key\"}" ]] || fail "the backup tool does not get the key as it reads it"
[[ "$(cat "$t/args")" == "restore made-up 20261230T023000Z" ]] || fail "the backup tool gets other arguments"
grep -q "ok made-up" "$t/said" || fail "a good restore is not reported"
if grep -rlF "$key" "$t/said" "$t/args" "$t/seen" "$t/work"; then fail "the key is in a log, an argument or the environment"; fi
# It fails: its own reason is shown, but never the key or a password from the app's .env.
mkdir "$t/app"; pw() { printf "$1%.0s" {1..40}; }
printf 'DB_OWNER_PASSWORD=%s\nDB_PASSWORD=%s\nDB_JOBS_PASSWORD=%s\nUMS_CLIENT_SECRET="quoted-secret"\n' "$(pw o)" "$(pw a)" "$(pw j)" > "$t/app/.env"
printf '{"ok":false,"error":"NOT RESTORED: refused for %s, %s, %s, %s and quoted-secret\\nNothing was changed"}\n' "$key" "$(pw o)" "$(pw a)" "$(pw j)" > "$t/answer"
try "$key" || { cat "$t/said"; fail "a failed restore stops the whole script"; }
grep -q "made-up: its database is NOT back yet: NOT RESTORED: refused for (hidden), (hidden), (hidden), (hidden) and (hidden) Nothing was changed (log" "$t/said" || { cat "$t/said"; fail "a failed restore's reason is not shown, or holds a secret"; }
echo "not JSON $key" > "$t/answer"; try "$key"; grep -q "NOT back yet: it gave no reason" "$t/said" || fail "an answer that is not JSON"
if grep -qF "$key" "$t/said"; then fail "the key is shown"; fi
rm "$t/answer"
# An app's own database: its passwords go to app-database.sh on standard input. One missing stops only that app.
mkdir -p "$t/ums/deploy/scripts"; made="$t/ums/deploy/scripts/app-database.sh"
printf '#!/usr/bin/env bash\necho "$*" > "$OUT/args"; cat > "$OUT/stdin"; if [[ $1 == refused ]]; then echo "FAILED  no room"; exit 1; fi; echo "OK"\n' > "$made"; chmod +x "$made"
{ echo 'set -euo pipefail'; awk '/^app_database\(\) \{/,/^}$/' restore-server.sh; echo 'app_database "$@"'; } > "$t/db.sh"
db() { OUT="$t" UMS_DIR="$t/ums" WORK="$t/work" PATH="$t/bin:$PATH" bash "$t/db.sh" "$@" > "$t/said" 2>&1; }
db maths-ranger "$t/app" || { cat "$t/said"; fail "an app's database"; }
[[ "$(cat "$t/args") $(xargs < "$t/stdin")" == "maths-ranger owner=$(pw o) app=$(pw a) jobs=$(pw j)" && ! -s "$t/said" ]] || fail "the wrong passwords, or they are shown"
sed -i '/JOBS/d' "$t/app/.env"; db maths-ranger "$t/app" && [[ "$(xargs < "$t/stdin")" == "owner=$(pw o) app=$(pw a)" ]] || fail "an app without a jobs login"
if db refused "$t/app"; then fail "a refusal counts as done"; fi; [[ "$(cat "$t/said")" == "FAILED  no room" ]] || fail "the refusal is not shown"
sed -i 's/^DB_PASSWORD=.*/DB_PASSWORD=short-one/' "$t/app/.env"; rm "$t/stdin"
if db maths-ranger "$t/app" || [[ -e "$t/stdin" ]]; then fail "a wrong password is used"; fi; grep -q "DB_PASSWORD in " "$t/said" && ! grep -q short-one "$t/said" || fail "a wrong password: what it says"
sed -i '/^DB_PASSWORD/d' "$t/app/.env"
if db maths-ranger "$t/app" || [[ -e "$t/stdin" ]]; then fail "a missing password is not noticed"; fi; grep -qx "DB_PASSWORD is missing from $t/app/.env" "$t/said" || fail "a missing password: what it says"
echo "   an app's database is made from its own .env, and a failure is explained without a secret"
for wrong in "$key$key" "$key $key" "" "not a key" "age1public"; do
  rm -f "$t/stdin"
  if try "$wrong"; then fail "takes something that is not one private key"; fi
  [[ ! -e "$t/stdin" ]] || fail "restores with something that is not one private key"
done
echo "   the apps' backups get the private key on standard input only, and only one key is taken"

# The timer that deletes old backups starts again after a real rebuild, where there is one, and never in a practice.
{ echo 'set -euo pipefail; ok() { :; }; warn() { :; }; practice="$1"'; awk '/^expire=/{on=1} on; /^if .*expire/{exit}' restore-server.sh | sed "s|/etc/systemd/system|$t/units|"; } > "$t/expire.sh"
printf '#!/usr/bin/env bash\necho "$*" >> "$OUT/systemctl"\n' > "$t/bin/systemctl"; chmod +x "$t/bin/systemctl"; mkdir "$t/units"
timer() { rm -f "$t/systemctl"; OUT="$t" PATH="$t/bin:$PATH" bash "$t/expire.sh" "$1"; cat "$t/systemctl" 2>/dev/null || true; }
[[ -z "$(timer "")" ]] || fail "starts a timer that is not there"
touch "$t/units/dino-backup-expire.timer"
[[ "$(timer "")" == "enable --now dino-backup-expire.timer" && -z "$(timer 1)" ]] || fail "the timer that deletes old backups"
echo "   the timer that deletes old backups starts again, but not in a practice"

# UMS's part, with stand-ins: nothing starts the backup container before the restore (version 1.0's would back up the empty
# database), a new backup is made after it, and an empty UMS is pointed out.
mkdir -p "$t/umsdir/deploy/scripts"; echo 'BACKUP_DIR=./backups' > "$t/umsdir/deploy/.env"
printf '#!/usr/bin/env bash\necho "restore $*, there: $(ls backups)" >> "$OUT/calls"\n' > "$t/umsdir/deploy/scripts/restore.sh"; chmod +x "$t/umsdir/deploy/scripts/restore.sh"
{ echo 'set -euo pipefail; ok() { echo "ok $*"; }; warn() { echo "warn $*"; }; die() { exit 1; }; say() { :; }; practice=""; keyfile=k'
  echo 'open() { mkdir "$OUT/20260101T000000Z"; tar -C "$OUT" -c 20260101T000000Z; rmdir "$OUT/20260101T000000Z"; }; field() { echo 20260101T000000Z; }'
  echo 'compose_all() { echo "compose $*" >> "$OUT/calls"; case "$*" in *"select "*) echo "$PEOPLE" ;; esac; }'
  awk '/^compose_all build --quiet/{on=1} /^wait_healthy\(\) \{/{on=0} on' restore-server.sh; awk '/^counts=/{on=1} /SKIP_CHECKS/{exit} on' restore-server.sh; } > "$t/ums.sh"
ums() { rm -rf "$t/calls" "$t/umsdir/deploy/backups"; OUT="$t" PEOPLE="$1" UMS_DIR="$t/umsdir" WORK="$t/work" bash "$t/ums.sh" > "$t/said" 2>&1 || { cat "$t/said"; fail "UMS's part of restore-server.sh"; }; }
ums "26 people and 1 schools"
grep -v 'select ' "$t/calls" > "$t/order"
[[ "$(cat "$t/order")" == "$(printf '%s\n' "compose build --quiet" "compose up -d --wait --wait-timeout 300 postgres" "restore -k k 20260101T000000Z, there: 20260101T000000Z" "compose exec -T backup /usr/local/bin/backup.sh")" ]] || { cat "$t/order"; fail "the order of UMS's restore and backup"; }
ums "0 people and 0 schools"
grep -q "warn UMS has 0 people.*EMPTY.*older copy" "$t/said" && ! grep -q backup.sh "$t/calls" || { cat "$t/said"; fail "an empty UMS is not pointed out, or is backed up"; }
echo "   UMS is backed up after its restore, never before, and an empty one is pointed out"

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
