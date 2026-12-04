#!/usr/bin/env bash
# Turns on central sign-up (docs/design/08-sign-up.md) on a realm that already exists.
# The realm file does this only when Keycloak first creates the realm.
#
#   1. Adds UMS_SIGNUP_CLIENT_SECRET to .env if it is missing.
#   2. Restarts keycloak and ums so they read it.
#   3. In realm mrsalih: creates client "ums-signup" (if missing), and turns on
#      "User registration" and "Verify email", and turns "Email as username" OFF
#      (pupils who join by class link, and PIN pupils, have usernames with no email).
#
# Run from deploy/ after `git pull && docker compose up -d --build`.
# Signs in to Keycloak's admin API inside the container as a master-realm admin:
# KC_ADMIN_USER (default: KC_BOOTSTRAP_ADMIN_USERNAME from .env, else bootstrap-admin); asks for the password.
# Safe to run again. Undo registration with: scripts/enable-signup.sh off
set -euo pipefail
cd "$(dirname "$0")/.."

mode="${1:-on}"
realm="${REALM:-mrsalih}"
[[ "$mode" == on || "$mode" == off ]] || { echo "Usage: $0 [on|off]" >&2; exit 2; }
[[ -f .env ]] || { echo "No .env here; run from deploy/." >&2; exit 1; }

getenv() { grep -E "^$1=" .env | tail -1 | cut -d= -f2- || true; }
ums_domain="$(getenv UMS_DOMAIN)"
[[ -n "$ums_domain" ]] || { echo "UMS_DOMAIN is not set in .env" >&2; exit 1; }

if [[ "$mode" == on ]]; then
  secret="$(getenv UMS_SIGNUP_CLIENT_SECRET)"
  if [[ -z "$secret" || "$secret" == change-me ]]; then
    secret="$(openssl rand -base64 48 | tr -d '/+=\n' | cut -c1-40)"
    if grep -qE '^UMS_SIGNUP_CLIENT_SECRET=' .env; then
      sed -i "s|^UMS_SIGNUP_CLIENT_SECRET=.*|UMS_SIGNUP_CLIENT_SECRET=${secret}|" .env
    else
      printf '\n# Keycloak client "ums-signup" (scripts/enable-signup.sh)\nUMS_SIGNUP_CLIENT_SECRET=%s\n' "$secret" >> .env
    fi
    echo "Added UMS_SIGNUP_CLIENT_SECRET to .env."
  fi
  docker compose up -d keycloak ums >/dev/null
  echo "Waiting for Keycloak..."
  for _ in $(seq 1 60); do
    docker compose exec -T keycloak bash -c 'exec 3<>/dev/tcp/127.0.0.1/9000 && printf "GET /health/ready HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n" >&3 && grep -q UP <&3' 2>/dev/null && break
    sleep 5
  done
fi

user="${KC_ADMIN_USER:-$(getenv KC_BOOTSTRAP_ADMIN_USERNAME)}"
user="${user:-bootstrap-admin}"
if [[ -z "${KC_ADMIN_PASSWORD:-}" ]]; then
  read -r -s -p "Keycloak admin password for $user: " KC_ADMIN_PASSWORD; echo
fi

# Password and client secret go in on stdin, not on a command line.
printf '%s\n%s\n' "$KC_ADMIN_PASSWORD" "${secret:-}" | docker compose exec -T keycloak bash -c '
  set -e
  read -r pw; read -r secret
  kc=/opt/keycloak/bin/kcadm.sh
  cfg=/tmp/kcadm-signup.config
  trap "rm -f $cfg" EXIT
  $kc config credentials --config "$cfg" --server http://localhost:8080 --realm master --user "$1" --password "$pw" >/dev/null
  if [[ "$3" == off ]]; then
    $kc update "realms/$2" --config "$cfg" -s registrationAllowed=false
  else
    id="$($kc get clients -r "$2" --config "$cfg" -q clientId=ums-signup --fields id --format csv --noquotes | head -1)"
    if [[ -z "$id" ]]; then
      $kc create clients -r "$2" --config "$cfg" -f - <<JSON
{ "clientId": "ums-signup", "name": "mr-salih.org", "enabled": true, "protocol": "openid-connect",
  "description": "UMS sign-up pages (docs/design/08-sign-up.md)",
  "publicClient": false, "secret": "$secret", "standardFlowEnabled": true, "directAccessGrantsEnabled": false,
  "serviceAccountsEnabled": false, "redirectUris": ["https://$4/signup/callback"], "webOrigins": [],
  "attributes": { "pkce.code.challenge.method": "S256" } }
JSON
      echo "Created client ums-signup."
    else
      $kc update "clients/$id" -r "$2" --config "$cfg" -s "secret=$secret" -s "redirectUris=[\"https://$4/signup/callback\"]"
      echo "Updated client ums-signup."
    fi
    $kc update "realms/$2" --config "$cfg" -s registrationAllowed=true -s registrationEmailAsUsername=false -s verifyEmail=true
  fi
  $kc get "realms/$2" --config "$cfg" --fields registrationAllowed,registrationEmailAsUsername,verifyEmail
' _ "$user" "$realm" "$mode" "$ums_domain"

echo
# Invitation emails: reuse Keycloak's email settings unless UMS already has its own.
if [[ "$mode" == on && -z "$(getenv UMS_SMTP_HOST)" ]]; then
  scripts/use-keycloak-email.sh || echo "UMS will hand invite links back instead of emailing them (see deploy/README.md)."
fi
if [[ "$mode" == on ]]; then
  echo "Done. Try https://$ums_domain/signup in a private window."
  echo "Each app also needs its return URL in UMS: scripts/app-signup.sh <app code> <https://app/...>"
fi
