#!/usr/bin/env bash
# Sets realm mrsalih's password policy to the one in keycloak/realm/mrsalih-realm.json:
#   length(8) and notUsername and notEmail and pwnedPasswords(1)
# pwnedPasswords (GDPR design rule 17, Dec 20 2026) refuses a new or changed password found in
# Have I Been Pwned's Pwned Passwords. Only the first 5 characters of the password's SHA-1 leave
# the server (k-anonymity), and if the service can't be reached the password is allowed.
# Existing passwords are not affected; the check runs when one is set or changed.
#
# Needed once on a realm that existed before the policy was added (the realm file applies only
# when Keycloak creates the realm), after a deploy whose Keycloak image has the pwnedPasswords
# provider. Run from deploy/. Signs in like set-realm-theme.sh (asks for the password).
set -euo pipefail
cd "$(dirname "$0")/.."

realm="${REALM:-mrsalih}"
policy="$(grep -E '"passwordPolicy"' keycloak/realm/mrsalih-realm.json | sed -E 's/.*"passwordPolicy": *"([^"]*)".*/\1/')"
[[ -n "$policy" ]] || { echo "No passwordPolicy in keycloak/realm/mrsalih-realm.json" >&2; exit 1; }

user="${KC_ADMIN_USER:-}"
if [[ -z "$user" && -f .env ]]; then
  user="$(grep -E '^KC_BOOTSTRAP_ADMIN_USERNAME=' .env | tail -1 | cut -d= -f2- || true)"
fi
user="${user:-bootstrap-admin}"
if [[ -z "${KC_ADMIN_PASSWORD:-}" ]]; then
  read -r -s -p "Keycloak admin password for $user: " KC_ADMIN_PASSWORD; echo
fi

printf '%s\n' "$KC_ADMIN_PASSWORD" | docker compose exec -T keycloak bash -c '
  set -e
  read -r pw
  kc=/opt/keycloak/bin/kcadm.sh
  cfg=/tmp/kcadm-policy.config
  trap "rm -f $cfg" EXIT
  $kc config credentials --config "$cfg" --server http://localhost:8080 --realm master --user "$1" --password "$pw" >/dev/null
  $kc update "realms/$2" --config "$cfg" -s "passwordPolicy=$3"
  $kc get "realms/$2" --config "$cfg" --fields passwordPolicy
' _ "$user" "$realm" "$policy"
echo "Done. New and changed passwords are now checked against Pwned Passwords."
