#!/usr/bin/env bash
# Adds the "export sign-in" flow and the ums-export client to realm mrsalih (GDPR day 4,
# docs/design/17-exports-and-alerts.md): before a bulk export link opens, UMS sends the person
# through ums-export, which asks for their password AND an authenticator app code (setting
# one up first if they have none). Other sign-ins are not changed.
#
# Needed once on a realm that existed before this change: the realm file adds them only when
# Keycloak creates the realm. Safe to run again (it skips what is there). Run from deploy/ after
# `docker compose up -d --build`. Until it has run, export links can't be opened
# (UMS_EXPORT_MFA=off turns the check off, for a stand-in only).
# Signs in to Keycloak's admin API inside the container as a master-realm admin:
# KC_ADMIN_USER (default: KC_BOOTSTRAP_ADMIN_USERNAME from .env, else bootstrap-admin); asks for the password.
set -euo pipefail
cd "$(dirname "$0")/.."

realm="${REALM:-mrsalih}"
url="${UMS_PUBLIC_URL:-}"
if [[ -z "$url" && -f .env ]]; then
  url="$(grep -E '^UMS_PUBLIC_URL=' .env | tail -1 | cut -d= -f2- || true)"
fi
if [[ -z "$url" && -f .env ]]; then
  d="$(grep -E '^UMS_DOMAIN=' .env | tail -1 | cut -d= -f2- || true)"
  [[ -n "$d" ]] && url="https://$d"
fi
[[ -n "$url" ]] || { echo "Set UMS_PUBLIC_URL (e.g. https://ums.mr-salih.org)" >&2; exit 2; }

user="${KC_ADMIN_USER:-}"
if [[ -z "$user" && -f .env ]]; then
  user="$(grep -E '^KC_BOOTSTRAP_ADMIN_USERNAME=' .env | tail -1 | cut -d= -f2- || true)"
fi
user="${user:-bootstrap-admin}"

if [[ -z "${KC_ADMIN_PASSWORD:-}" ]]; then
  read -r -s -p "Keycloak admin password for $user: " KC_ADMIN_PASSWORD; echo
fi

# KC_EXEC: how to run a command in the Keycloak container (tests use `docker exec -i <name>`);
# KC_SERVER: Keycloak's address inside it (the preview's is http://localhost:8080/auth).
# The password goes in on stdin, not on a command line.
printf '%s\n' "$KC_ADMIN_PASSWORD" | ${KC_EXEC:-docker compose exec -T keycloak} bash -c '
  set -euo pipefail
  read -r pw
  kc=/opt/keycloak/bin/kcadm.sh
  cfg=/tmp/kcadm-export.config
  trap "rm -f $cfg" EXIT
  k() { $kc "$@" --config "$cfg"; }
  realm="$2"; url="$3"; flow="export sign-in"; f="export%20sign-in"
  # The image has no awk: read the csv in bash.
  flow_id() { k get "authentication/flows" -r "$realm" --fields id,alias --format csv --noquotes | while IFS=, read -r i a; do [[ "$a" == "$flow" ]] && echo "$i"; done; true; }
  $kc config credentials --config "$cfg" --server "$4" --realm master --user "$1" --password "$pw" >/dev/null

  id=$(flow_id)
  if [[ -z "$id" ]]; then
    k create authentication/flows -r "$realm" -s "alias=$flow" -s providerId=basic-flow -s topLevel=true -s builtIn=false \
      -s "description=Password, then an authenticator app code (set one up if there is none). Only for the ums-export client." >/dev/null
    k create "authentication/flows/$f/executions/execution" -r "$realm" -s provider=auth-username-password-form >/dev/null
    k create "authentication/flows/$f/executions/execution" -r "$realm" -s provider=auth-otp-form >/dev/null
    for e in $(k get "authentication/flows/$f/executions" -r "$realm" --fields id --format csv --noquotes); do
      k update "authentication/flows/$f/executions" -r "$realm" -b "{\"id\":\"$e\",\"requirement\":\"REQUIRED\"}"
    done
    id=$(flow_id)
    echo "Made flow \"$flow\" ($id)."
  else
    echo "Flow \"$flow\" is there already ($id)."
  fi

  if [[ -z "$(k get clients -r "$realm" -q clientId=ums-export --fields id --format csv --noquotes)" ]]; then
    k create clients -r "$realm" -f - >/dev/null <<JSON
{"clientId":"ums-export","name":"mr-salih.org","enabled":true,"protocol":"openid-connect","publicClient":true,
 "description":"UMS export links: a fresh sign-in with password and authenticator app code before a bulk export opens",
 "standardFlowEnabled":true,"directAccessGrantsEnabled":false,"serviceAccountsEnabled":false,
 "redirectUris":["$url/signup/callback"],"webOrigins":[],
 "attributes":{"pkce.code.challenge.method":"S256","post.logout.redirect.uris":"+"},
 "authenticationFlowBindingOverrides":{"browser":"$id"}}
JSON
    echo "Made client ums-export (redirect $url/signup/callback)."
  else
    echo "Client ums-export is there already."
  fi
  k get "authentication/flows/$f/executions" -r "$realm" --fields displayName,requirement --format csv --noquotes
' _ "$user" "$realm" "$url" "${KC_SERVER:-http://localhost:8080}"

echo
echo "Done. Export links now ask for a password and an authenticator app code."
