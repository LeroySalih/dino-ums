#!/usr/bin/env bash
# What deploy/Caddyfile really writes to the log, on a throwaway Caddy whose UMS and Keycloak don't answer, so
# every visit is an error as well: one line per visit with CADDY_ACCESS_LOG=log, none without it, and never a
# single-use code, a query, a cookie, a sign-in token or an id. Run by scripts/release-test.sh; needs only Docker.
set -euo pipefail
cd "$(dirname "$0")/../.."
image="${CADDY_IMAGE:-caddy:2.11-alpine}" name="ums-access-log-test"
trap 'docker rm -f $name-on $name-off >/dev/null 2>&1 || true' EXIT
fail() { echo "FAILED  $*"; exit 1; }
id=3f2b8c1e-0d4a-4c55-9a7e-1b2c3d4e5f60
for mode in on off; do
  set --; [[ $mode == off ]] || set -- -e CADDY_ACCESS_LOG=log
  docker run -d --name "$name-$mode" "$@" -e ACME_EMAIL=x@example.invalid -e CADDY_GLOBAL_OPTIONS="auto_https off" -e KC_ADMIN_ALLOW_IPS=127.0.0.1/32 \
    -e UMS_DOMAIN=http://ums.test -e AUTH_DOMAIN=http://auth.test -v "$PWD/deploy/Caddyfile:/etc/caddy/Caddyfile:ro" "$image" >/dev/null
  for _ in $(seq 40); do docker exec "$name-$mode" wget -qO /dev/null http://127.0.0.1:2019/config/ 2>/dev/null && break; sleep 0.25; done
  for uri in ums.test/export/SECRET ums.test/signup/INVITE/abcdefg ums.test/v1/invitations/abcdefg/accept "ums.test/school/$id/staff" "auth.test/realms/mrsalih/login-actions/action-token?key=SECRET"; do
    docker exec "$name-$mode" wget -qO /dev/null -T 5 --header "Host: ${uri%%/*}" --header "Cookie: s=SECRET" --header "Authorization: Bearer SECRET" \
      --header "Referer: https://ums.test/export/SECRET" "http://127.0.0.1/${uri#*/}" 2>/dev/null || true
  done
  sleep 0.5; log="$(docker logs "$name-$mode" 2>&1)"
  visits="$(grep -c '"logger":"http.log.access' <<<"$log" || true)" errors="$(grep -c '"logger":"http.log.error' <<<"$log" || true)"
  [[ $mode == on && $visits == 5 || $mode == off && $visits == 0 ]] || fail "access log $mode: $visits lines for 5 visits"
  (( errors == 5 )) || fail "access log $mode: $errors error lines, not 5, so they were not checked"
  if grep -E "SECRET|abcdefg|$id" <<<"$log"; then fail "access log $mode: the lines above hold a code, a cookie, a token or an id"; fi
done
# Exactly these fields, in a visit line and in an error line: the DPIA lists them, so a new one fails here.
fields() { docker logs "$name-on" 2>&1 | grep -F "\"logger\":\"$1" | sed -n 1p | grep -oE '"[a-z_]+":' | tr -d '":' | paste -sd' '; }
visit="$(fields http.log.access)" error="$(fields http.log.error)"
[[ "$visit" == "level ts logger msg request client_ip method host uri size status" ]] || fail "a visit line holds: $visit"
[[ "$error" == "level ts logger msg request client_ip method host uri status err_trace" ]] || fail "an error line holds: $error"
grep -q '"/school//staff"' <<<"$(docker logs "$name-on" 2>&1)" || fail "the address is not readable for the scan"
grep -q '"client_ip":"127.0.0.1"' <<<"$(docker logs "$name-on" 2>&1)" || fail "no visitor's address, which the scan needs"
echo "OK  Caddy's log: on, off, and without codes, queries, headers or ids, also in errors"
