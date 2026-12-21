#!/usr/bin/env bash
# Adds two-step sign-in to realm mrsalih (GDPR design rule 24, Dec 20 2026): a one-time code step
# for anyone who has set one up, and the token marks UMS checks (amr "otp"). The realm file has
# them already; this is for a realm made before. Safe to run again. Run from deploy/ after a
# deploy. Signs in like set-realm-theme.sh (asks for the Keycloak admin password).
#
# Then, for the separate admin login (deploy/README.md, "Site admin sign-in"):
#   docker compose exec ums node scripts/make-platform-admin.js admin-address@... --create
#   sign in at https://UMS_DOMAIN/admin with it, set up the one-time code, sign out, sign in again
#   set UMS_ADMIN_TWO_STEP=on and UMS_ADMIN_SEPARATE_LOGIN=on in .env, then docker compose up -d ums
set -euo pipefail
cd "$(dirname "$0")/.."
realm="${REALM:-mrsalih}"
user="${KC_ADMIN_USER:-}"
if [[ -z "$user" && -f .env ]]; then
  user="$(grep -E '^KC_BOOTSTRAP_ADMIN_USERNAME=' .env | tail -1 | cut -d= -f2- || true)"
fi
user="${user:-bootstrap-admin}"
if [[ -z "${KC_ADMIN_PASSWORD:-}" ]]; then
  read -r -s -p "Keycloak admin password for $user: " KC_ADMIN_PASSWORD; echo
fi
# The password goes in on stdin, then the script.
{ printf '%s\n' "$KC_ADMIN_PASSWORD"; cat keycloak/scripts/two-step.sh; } \
  | docker compose exec -T keycloak bash -c 'read -r KC_PW; export KC_PW; bash -s -- "$@"' _ "$user" "$realm"
