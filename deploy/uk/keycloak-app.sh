# Runs INSIDE the Keycloak container: uk_apps_keycloak (lib-setup.sh) pipes the secrets (read by a
# small wrapper into SETUP_SECRET and SECRETS), then this script, in on stdin, so no secret is on a
# command line. Never prints a secret. Makes each app's sign-in client, or updates the one there is.
# Service accounts are on, so that the app's server can read UMS's feed of deleted people with its own token.
# Environment (not secret): SETUP_CLIENT, REALM, APPS (see lib-setup.sh).
set -euo pipefail
: "${SETUP_SECRET:?}" "${SECRETS:?}" "${APPS:?}"

kc=/opt/keycloak/bin/kcadm.sh
work="$(mktemp -d)"; chmod 700 "$work"
cfg="$work/kcadm.config"
k() { "$kc" "$@" --config "$cfg"; }
json() { sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' <<<"$1"; }   # a value inside "..." in JSON
idof() { k get "$1" -r "$2" -q "$3=$4" -q exact=true --fields id --format csv --noquotes </dev/null | head -n 1; }
finish() {   # also after a failure: temporary admins don't stay
  local code=$? id
  if id="$(idof clients master clientId "$SETUP_CLIENT")" && [[ -n "$id" ]] && k delete "clients/$id" -r master >/dev/null; then
    echo "Keycloak: temporary setup client removed"
  else echo "Keycloak: could NOT remove the temporary setup client $SETUP_CLIENT"; code=1; fi
  rm -rf "$work"; exit "$code"
}
k config credentials --server http://localhost:8080 --realm master --client "$SETUP_CLIENT" --secret "$SETUP_SECRET" >/dev/null
trap finish EXIT
echo "Keycloak: signed in with the temporary setup client"

read -r -a secrets <<<"$SECRETS"
n=0
while IFS=$'\t' read -r code client host name _ <&3; do
  secret="${secrets[n]:-}"; n=$((n + 1))
  [[ -n "$secret" ]] || { echo "Keycloak: no secret for $code"; exit 1; }
  f="$work/client.json"
  cat >"$f" <<JSON
{"clientId":"$client","name":"$(json "$name")","enabled":true,"protocol":"openid-connect","publicClient":false,
 "clientAuthenticatorType":"client-secret","secret":"$(json "$secret")",
 "standardFlowEnabled":true,"directAccessGrantsEnabled":false,"implicitFlowEnabled":false,
 "serviceAccountsEnabled":true,
 "redirectUris":["https://$host/auth/callback"],"webOrigins":["https://$host"],
 "attributes":{"pkce.code.challenge.method":"S256","post.logout.redirect.uris":"https://$host/*"}}
JSON
  id="$(idof clients "$REALM" clientId "$client")"
  if [[ -n "$id" ]]; then k update "clients/$id" -r "$REALM" -f "$f" >/dev/null </dev/null; echo "Keycloak: client $client updated (https://$host)"
  else k create clients -r "$REALM" -f "$f" >/dev/null </dev/null; echo "Keycloak: client $client created (https://$host)"; fi
done 3<<<"$APPS"
