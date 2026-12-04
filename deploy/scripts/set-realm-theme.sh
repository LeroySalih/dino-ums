#!/usr/bin/env bash
# Switch realm mrsalih's sign-in pages and emails to a theme (default "dino", the DINO look),
# or back to Keycloak's own look with: scripts/set-realm-theme.sh keycloak
#
# Needed once on a realm that existed before the theme was added: the realm file sets the theme
# only when Keycloak creates the realm. Run from deploy/ after `docker compose up -d --build`.
# Signs in to Keycloak's admin API inside the container as a master-realm admin:
# KC_ADMIN_USER (default: KC_BOOTSTRAP_ADMIN_USERNAME from .env, else bootstrap-admin); asks for the password.
set -euo pipefail
cd "$(dirname "$0")/.."

theme="${1:-dino}"
realm="${REALM:-mrsalih}"
case "$theme" in
  dino) login_theme=dino; email_theme=dino ;;
  keycloak) login_theme=keycloak.v2; email_theme=keycloak ;;
  *) echo "Usage: $0 [dino|keycloak]" >&2; exit 2 ;;
esac

user="${KC_ADMIN_USER:-}"
if [[ -z "$user" && -f .env ]]; then
  user="$(grep -E '^KC_BOOTSTRAP_ADMIN_USERNAME=' .env | tail -1 | cut -d= -f2- || true)"
fi
user="${user:-bootstrap-admin}"

if [[ -z "${KC_ADMIN_PASSWORD:-}" ]]; then
  read -r -s -p "Keycloak admin password for $user: " KC_ADMIN_PASSWORD; echo
fi

# The password goes in on stdin, not on a command line.
printf '%s\n' "$KC_ADMIN_PASSWORD" | docker compose exec -T keycloak bash -c '
  set -e
  read -r pw
  kc=/opt/keycloak/bin/kcadm.sh
  cfg=/tmp/kcadm-theme.config
  trap "rm -f $cfg" EXIT
  $kc config credentials --config "$cfg" --server http://localhost:8080 --realm master --user "$1" --password "$pw" >/dev/null
  $kc update "realms/$2" --config "$cfg" -s "loginTheme=$3" -s "emailTheme=$4"
  $kc get "realms/$2" --config "$cfg" --fields loginTheme,emailTheme
' _ "$user" "$realm" "$login_theme" "$email_theme"

domain="$(grep -E '^AUTH_DOMAIN=' .env 2>/dev/null | tail -1 | cut -d= -f2- || true)"
echo
echo "Done. Open https://${domain:-<AUTH_DOMAIN>}/realms/$realm/account in a private window to see the sign-in page."
