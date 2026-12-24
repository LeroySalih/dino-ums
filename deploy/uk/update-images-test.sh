#!/usr/bin/env bash
# Tests update-images.sh for real, as scripts/release-test.sh does: a throwaway stack goes from an
# old Caddy to a new one, then to a broken one (which must be undone), then the same for ntfy.
# Needs root (or sudo without a password) and Docker, and refuses where an ntfy container already
# runs. Everything is removed at the end.
set -euo pipefail
cd "$(dirname "$0")"
[[ $EUID -eq 0 ]] || exec sudo -n --preserve-env=CADDY_IMAGE,NTFY_OLD_IMAGE "$PWD/update-images-test.sh"
CADDY_IMAGE="${CADDY_IMAGE:-caddy:2.11-alpine}"
NTFY_IMAGE="$(awk '$1 == "image:" { print $2; exit }' ../ntfy/compose.yml)"
NTFY_OLD_IMAGE="${NTFY_OLD_IMAGE:-binwiederhier/ntfy:v2.38.3}"
TAG=caddy:update-images-test
if docker inspect ntfy >/dev/null 2>&1; then echo "an ntfy container already runs here: not testing" >&2; exit 1; fi
t="$(mktemp -d)"; chmod 755 "$t"
cleanup() {
  code=$?
  docker compose -f "$t/stack/compose.yml" down -v >/dev/null 2>&1 || true
  docker rm -f ntfy >/dev/null 2>&1 || true
  docker image rm -f "$TAG" caddy:before-update caddy:update-images-test-old caddy:update-images-test-bad >/dev/null 2>&1 || true
  rm -rf "$t"
  exit $code
}
trap cleanup EXIT
fail() { echo "FAILED  $*"; [[ ! -f "$t/log" ]] || sed 's/^/   /' "$t/log"; exit 1; }

mkdir -p "$t/stack" "$t/ums/deploy/ntfy" "$t/ntfy"
# STATUS and SETTINGS come from the image, so one image can answer wrongly and one refuse the settings.
cat > "$t/stack/Caddyfile" <<'CADDY'
{
	local_certs
	skip_install_trust
}
one.update-test.invalid, two.update-test.invalid {
	respond "hello" {$STATUS}
	{$SETTINGS}
}
down.update-test.invalid {
	respond 503
}
CADDY
cat > "$t/stack/compose.yml" <<YML
name: update-images-test
services:
  caddy:
    image: $TAG
    pull_policy: never
    ports: ["127.0.0.1::443"]
    volumes: ["./Caddyfile:/etc/caddy/Caddyfile:ro", "data:/data"]
  other:
    image: $CADDY_IMAGE
    command: sleep infinity
volumes: { data: }
YML
build() { printf 'FROM %s\nLABEL test=%s\nENV STATUS=%s SETTINGS=%s\n' "$CADDY_IMAGE" "$1" "$2" "$3" | docker build -q -t "$1" - >/dev/null; }
build caddy:update-images-test-old 200 ""
docker image tag caddy:update-images-test-old "$TAG"
docker compose -f "$t/stack/compose.yml" up -d >/dev/null 2>&1
id() { docker inspect -f '{{.Image}}' "$(docker compose -f "$t/stack/compose.yml" ps -q "$1")"; }
other="$(docker compose -f "$t/stack/compose.yml" ps -q other)"
old="$(id caddy)"
# A fixed port from here on: Docker would pick a new one for each new container.
port=$(( 20000 + RANDOM % 10000 ))
sed -i "s/127.0.0.1::443/127.0.0.1:$port:443/" "$t/stack/compose.yml"
docker compose -f "$t/stack/compose.yml" up -d >/dev/null 2>&1
for _ in $(seq 20); do curl -skf --noproxy '*' -o /dev/null --resolve "one.update-test.invalid:$port:127.0.0.1" "https://one.update-test.invalid:$port/" && break; sleep 1; done

export UMS_DIR="$t/ums" STACK="$t/stack" NTFY_DIR="$t/ntfy" RUN_AS=root HTTPS_PORT="$port" TRIES=4 SITE_CURL="curl -k --noproxy *"
run() { ./update-images.sh "$@" > "$t/log" 2>&1; }

run check || fail "check"
grep -q 'update-images-test-caddy-1: .*days ago' "$t/log" || fail "check does not list Caddy"
[[ "$(id caddy)" == "$old" ]] || fail "check changed something"
echo "OK  check lists the images and changes nothing"

build "$TAG" 200 ""
docker image inspect -f '{{.Id}}' "$TAG" > "$t/good"
[[ "$(cat "$t/good")" != "$old" ]] || fail "the test's images are the same"
run || fail "a good Caddy"
[[ "$(id caddy)" == "$(cat "$t/good")" ]] || fail "Caddy was not replaced"
grep -q 'all 2 sites answer as before' "$t/log" && grep -q 'down.update-test.invalid is not working now' "$t/log" || fail "the sites were not checked"
run || fail "second run"
grep -q 'already the newest build' "$t/log" || fail "the second run did not leave Caddy alone"
echo "OK  a good Caddy goes in, every site is checked, and a second run changes nothing"

build "$TAG" 404 ""
if run; then fail "a Caddy that answers wrongly was kept"; fi
[[ "$(id caddy)" == "$(cat "$t/good")" ]] && grep -q '200 before, 404 now' "$t/log" && grep -q 'every site answers' "$t/log" || fail "the old Caddy did not come back"
echo "OK  a Caddy that answers wrongly is undone"

build "$TAG" 200 no_such_setting
if run; then fail "a Caddy that refuses the settings was used"; fi
[[ "$(id caddy)" == "$(cat "$t/good")" ]] && grep -q 'does not accept' "$t/log" || fail "wrong message for refused settings"
[[ "$(docker compose -f "$t/stack/compose.yml" ps -q other)" == "$other" ]] || fail "another container in the project was replaced"
docker image tag "$(cat "$t/good")" "$TAG"
echo "OK  a Caddy that refuses the server's settings never starts; other containers are left alone"

# ntfy: install.sh itself is tested by ../ntfy/test.sh, so a stand-in passes or fails here.
ntfy_compose() { printf 'name: ntfy\nservices:\n  ntfy:\n    image: %s\n    container_name: ntfy\n    command: serve\n    healthcheck: { test: ["CMD", "wget", "-qO-", "http://127.0.0.1/v1/health"], interval: 2s }\n' "$1"; }
installer() { printf '#!/bin/sh\ndocker compose -f "$(dirname "$0")/compose.yml" up -d --wait\n%s\n' "$1"; }
running() { docker inspect -f '{{.Config.Image}}' ntfy; }
ntfy_compose "$NTFY_OLD_IMAGE" > "$t/ntfy/compose.yml"; installer "" > "$t/ntfy/install.sh"; chmod +x "$t/ntfy/install.sh"
"$t/ntfy/install.sh" >/dev/null 2>&1
ntfy_compose "$NTFY_IMAGE" > "$t/ums/deploy/ntfy/compose.yml"; touch "$t/ums/deploy/ntfy/test.sh" "$t/ums/deploy/ntfy/README.md"
installer 'echo "a check failed"; exit 1' > "$t/ums/deploy/ntfy/install.sh"
if run; then fail "a failed ntfy update was reported as done"; fi
[[ "$(running)" == "$NTFY_OLD_IMAGE" ]] && grep -q 'a check failed' "$t/log" || fail "the old ntfy did not come back"
installer "" > "$t/ums/deploy/ntfy/install.sh"
run || fail "the ntfy update"
[[ "$(running)" == "$NTFY_IMAGE" ]] || fail "ntfy was not updated"
run || fail "ntfy, second run"
grep -q 'already the version' "$t/log" || fail "the second run did not leave ntfy alone"
echo "OK  ntfy is updated, undone when its checks fail, and left alone when current"
