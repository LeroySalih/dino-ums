# Runs INSIDE the Keycloak container: 2-install.sh pipes the secrets (read by a small wrapper
# into SETUP_SECRET, DASH_SECRET, ADMIN_PW, KC_ADMIN_PW, SMTP_PW), then this script, in on stdin,
# so no secret is on a command line. Never prints a secret. Safe to run again: it creates what
# is missing and sets the rest from the secrets file.
# Environment (not secret): SETUP_CLIENT, REALM, ORG_NAME, DASHBOARD_URL, ADMIN_EMAIL,
# KC_ADMIN_USER, SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_FROM_ADDR, SMTP_FROM_NAME.
set -euo pipefail
: "${SETUP_SECRET:?}" "${DASH_SECRET:?}" "${ADMIN_PW:?}" "${KC_ADMIN_PW:?}"

kc=/opt/keycloak/bin/kcadm.sh
work="$(mktemp -d)"; chmod 700 "$work"; trap 'rm -rf "$work"' EXIT
cfg="$work/kcadm.config"
k() { "$kc" "$@" --config "$cfg"; }
json() { sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' <<<"$1"; }   # a value inside "..." in JSON
idof() { k get "$1" -r "$2" -q "$3=$4" -q exact=true --fields id --format csv --noquotes | head -n 1; }

k config credentials --server http://localhost:8080 --realm master --client "$SETUP_CLIENT" --secret "$SETUP_SECRET" >/dev/null
echo "Keycloak: signed in with the temporary setup client"

# 1. The dashboard's sign-in client.
f="$work/client.json"
cat >"$f" <<JSON
{"clientId":"dino-webhook","name":"DINO deploys","enabled":true,"publicClient":false,
 "clientAuthenticatorType":"client-secret","secret":"$(json "$DASH_SECRET")",
 "standardFlowEnabled":true,"directAccessGrantsEnabled":false,"implicitFlowEnabled":false,
 "serviceAccountsEnabled":false,
 "redirectUris":["$DASHBOARD_URL/callback"],"webOrigins":["$DASHBOARD_URL"],
 "attributes":{"pkce.code.challenge.method":"S256","post.logout.redirect.uris":"$DASHBOARD_URL/*"}}
JSON
id="$(idof clients "$REALM" clientId dino-webhook)"
if [[ -n "$id" ]]; then k update "clients/$id" -r "$REALM" -f "$f" >/dev/null; echo "Keycloak: client dino-webhook updated"
else k create clients -r "$REALM" -f "$f" >/dev/null; echo "Keycloak: client dino-webhook created"; fi

# 2. "Signing in to ..." on the sign-in page shows these clients' names.
for c in ums-signup ums-export; do
  id="$(idof clients "$REALM" clientId "$c")"
  [[ -n "$id" ]] && k update "clients/$id" -r "$REALM" -s "name=$ORG_NAME" >/dev/null && echo "Keycloak: $c is now called $ORG_NAME"
done

# 3. The UK site admin login: made if missing, password from the secrets file, one-time code at
#    first sign-in (until one is set up).
id="$(idof users "$REALM" email "$ADMIN_EMAIL")"
if [[ -z "$id" ]]; then
  k create users -r "$REALM" -s "username=$ADMIN_EMAIL" -s "email=$ADMIN_EMAIL" -s emailVerified=true -s enabled=true \
    -s 'requiredActions=["CONFIGURE_TOTP"]' >/dev/null
  id="$(idof users "$REALM" email "$ADMIN_EMAIL")"
  echo "Keycloak: user $ADMIN_EMAIL created"
fi
f="$work/pw.json"
printf '{"type":"password","temporary":false,"value":"%s"}' "$(json "$ADMIN_PW")" >"$f"
k update "users/$id/reset-password" -r "$REALM" -f "$f" >/dev/null
k update "users/$id" -r "$REALM" -s enabled=true >/dev/null
echo "Keycloak: password for $ADMIN_EMAIL set from the secrets file"

# 4. The realm's email (verification and password emails), the same server UMS uses, and
#    "Forgot your password?", which needs it.
if [[ -n "${SMTP_HOST:-}" ]]; then
  ssl=false; tls=true; [[ "$SMTP_PORT" == 465 ]] && { ssl=true; tls=false; }
  f="$work/realm.json"
  cat >"$f" <<JSON
{"resetPasswordAllowed":true,"smtpServer":{"host":"$(json "$SMTP_HOST")","port":"$(json "$SMTP_PORT")","from":"$(json "$SMTP_FROM_ADDR")",
 "fromDisplayName":"$(json "$SMTP_FROM_NAME")","auth":"$([[ -n "$SMTP_USER" ]] && echo true || echo false)",
 "user":"$(json "$SMTP_USER")","password":"$(json "$SMTP_PW")","ssl":"$ssl","starttls":"$tls"}}
JSON
  k update "realms/$REALM" -f "$f" >/dev/null
  echo "Keycloak: realm email set to $SMTP_HOST, from $SMTP_FROM_ADDR; \"Forgot your password?\" is on"
else
  echo "Keycloak: no UMS_SMTP_HOST in UMS's .env, realm email left as it is"
fi

# 5. Your own console admin in the master realm (password from the secrets file, one-time code
#    at first sign-in), then the bootstrap admin Keycloak made at its first start goes.
f="$work/kcpw.json"
printf '{"type":"password","temporary":false,"value":"%s"}' "$(json "$KC_ADMIN_PW")" >"$f"
id="$(idof users master username "$KC_ADMIN_USER")"
if [[ -z "$id" ]]; then
  k create users -r master -s "username=$KC_ADMIN_USER" -s enabled=true -s 'requiredActions=["CONFIGURE_TOTP"]' >/dev/null
  id="$(idof users master username "$KC_ADMIN_USER")"
  echo "Keycloak: console admin $KC_ADMIN_USER created"
fi
k update "users/$id/reset-password" -r master -f "$f" >/dev/null
k add-roles -r master --uusername "$KC_ADMIN_USER" --rolename admin >/dev/null
echo "Keycloak: $KC_ADMIN_USER has the admin role, password from the secrets file"
if [[ "$KC_ADMIN_USER" != bootstrap-admin ]]; then
  id="$(idof users master username bootstrap-admin)"
  [[ -n "$id" ]] && k delete "users/$id" -r master >/dev/null && echo "Keycloak: bootstrap-admin removed"
fi

# 6. Remove the temporary admin client (Keycloak's advice: temporary admins don't stay).
id="$(idof clients master clientId "$SETUP_CLIENT")"
[[ -n "$id" ]] && k delete "clients/$id" -r master >/dev/null && echo "Keycloak: temporary setup client removed"
