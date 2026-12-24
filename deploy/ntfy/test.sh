#!/usr/bin/env bash
# Tests install.sh for real, as scripts/release-test.sh does: a throwaway Caddy with its own
# certificates, then the installer twice. Needs root (or sudo without a password) and Docker, and
# refuses where an ntfy container already runs. Everything is removed at the end.
set -euo pipefail
cd "$(dirname "$0")"
[[ $EUID -eq 0 ]] || exec sudo -n --preserve-env=CADDY_IMAGE "$PWD/test.sh"
CADDY_IMAGE="${CADDY_IMAGE:-caddy:2.11-alpine}"
if docker inspect ntfy >/dev/null 2>&1; then echo "an ntfy container already runs here: not testing" >&2; exit 1; fi
t="$(mktemp -d)"; made_net=""
cleanup() {
  code=$?
  [[ $code -eq 0 ]] || docker logs --tail 30 ntfy 2>/dev/null || true
  docker rm -f ntfy ntfy-test-caddy >/dev/null 2>&1 || true
  [[ -z "$made_net" ]] || docker network rm dino-app >/dev/null 2>&1 || true
  rm -rf "$t"
  exit $code
}
trap cleanup EXIT
fail() { echo "FAILED  $*"; exit 1; }
docker network inspect dino-app >/dev/null 2>&1 || { docker network create dino-app >/dev/null; made_net=yes; }

mkdir -p "$t/ntfy" "$t/apps" "$t/conf"; chmod 755 "$t" "$t/apps"
cp compose.yml install.sh "$t/ntfy/"
printf '{\n\tlocal_certs\n\tskip_install_trust\n}\nimport /etc/caddy/apps/*.caddy\n' > "$t/Caddyfile"; chmod 644 "$t/Caddyfile"
echo 'DOMAIN="release-test.invalid"' > "$t/conf/settings.env"
printf 'UMS_DOMAIN=ums.release-test.invalid\nUMS_NTFY_URL=\n' > "$t/ums.env"
docker run -d --name ntfy-test-caddy --network dino-app -p 127.0.0.1::443 -v "$t/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$t/apps:/etc/caddy/apps:ro" "$CADDY_IMAGE" >/dev/null
port="$(docker port ntfy-test-caddy 443/tcp | head -1 | sed 's/.*://')"
export CONF="$t/conf" SITES="$t/apps" UMS_ENV="$t/ums.env" SKIP_DNS=1 CADDY_ID=ntfy-test-caddy
export NTFY_CURL="curl -k --noproxy * --connect-to ::127.0.0.1:$port"

# No network for Caddy and the apps: the advice depends on whether the dashboard's code has it.
mkdir "$t/stack"; echo 'services: {}' > "$t/stack/ums.override.yml"
if NET=ntfy-test-none STACK="$t/stack" "$t/ntfy/install.sh" > "$t/log-0" 2>&1; then fail "installed without the network"; fi
grep -q 'too old for it.*deploy-dashboard.sh' "$t/log-0" || { cat "$t/log-0"; fail "old dashboard code: wrong advice"; }
echo '# /etc/dino-caddy/apps' >> "$t/stack/ums.override.yml"
if NET=ntfy-test-none STACK="$t/stack" "$t/ntfy/install.sh" > "$t/log-0" 2>&1; then fail "installed without the network"; fi
! grep -q 'too old' "$t/log-0" || fail "current dashboard code: wrong advice"
[[ ! -e "$t/conf/ntfy.env" ]] || fail "a refused install left files"
echo "OK  without the network it stops, changes nothing and says what to run"

for run in 1 2; do
  "$t/ntfy/install.sh" > "$t/log-$run" 2>&1 || { cat "$t/log-$run"; fail "install.sh, run $run"; }
  while IFS='=' read -r k v; do
    [[ "$k" == *_TOKEN || "$k" == *_PASSWORD || "$k" == *_HASH ]] || continue
    ! grep -qF -- "$v" "$t/log-$run" || fail "run $run printed $k"
  done < "$t/conf/ntfy.env"
  cp "$t/conf/ntfy.env" "$t/secrets-$run"
  echo "OK  install.sh run $run: every check passed, no secret printed"
done
cmp -s "$t/secrets-1" "$t/secrets-2" || fail "the second run changed the password or tokens"
[[ "$(stat -c %a "$t/conf/ntfy.env")" == 600 ]] || fail "ntfy.env is not root only"
get() { grep "^$1=" "$2" | cut -d= -f2-; }
[[ "$(get UMS_NTFY_TOKEN "$t/ums.env")" == "$(get UMS_LIVE_TOKEN "$t/conf/ntfy.env")" && "$(grep -c '^UMS_NTFY_URL=https://ntfy.release-test.invalid$' "$t/ums.env")" == 1 ]] || fail "UMS's .env"
grep -q '^UMS_DOMAIN=ums.release-test.invalid$' "$t/ums.env" || fail "UMS's other settings changed"
echo "OK  same secrets on both runs; UMS's settings are in place"

# UMS's own sender (testbed/ums/src/alerts.js) format, read back as the phone.
read -r -a C <<<"$NTFY_CURL"
"${C[@]}" -fsS -o /dev/null -H "Authorization: Bearer $(get UMS_NTFY_TOKEN "$t/ums.env")" -H 'content-type: application/json' \
  -d '{"topic":"ums-live","title":"UMS alert: release test","priority":4,"tags":["rotating_light"],"message":"ids only"}' https://ntfy.release-test.invalid
"${C[@]}" -fsS -u "leroy:$(get PHONE_PASSWORD "$t/conf/ntfy.env")" 'https://ntfy.release-test.invalid/ums-live/json?poll=1' > "$t/got"
grep -q '"title":"UMS alert: release test"' "$t/got" || fail "UMS's alert did not reach the topic"
echo "OK  an alert in UMS's format reaches the phone's topic"
