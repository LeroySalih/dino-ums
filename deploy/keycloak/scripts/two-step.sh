# Runs INSIDE the Keycloak container (deploy/scripts/set-admin-two-step.sh pipes it in).
# Args: admin user, realm. KC_PW holds the admin password. KCADM may point at kcadm.sh.
# Safe to run again: it only adds what is missing.
#   1. a "two-step sign-in" step in the sign-in flow: a one-time code for anyone who has set
#      one up (platform admins must), marked in the token's amr as "otp";
#   2. the AMR token mapper on the clients UMS checks it on (ums-signup, claude-ums-mcp).
set -euo pipefail
user="$1"; realm="$2"
kc="${KCADM:-/opt/keycloak/bin/kcadm.sh}"
server="${KC_SERVER:-http://localhost:8080}"
cfg="$(mktemp)"; trap 'rm -f "$cfg"' EXIT
"$kc" config credentials --config "$cfg" --server "$server" --realm master --user "$user" --password "$KC_PW" >/dev/null
k() { "$kc" "$@" --config "$cfg"; }

parent="browser with pupil pin forms"
sub="two-step sign-in"
enc() { printf '%s' "$1" | sed 's/ /%20/g'; }
# One line per step: id,displayName,providerId,requirement,authenticationConfig (no python here).
rows() { k get "authentication/flows/$(enc "$1")/executions" -r "$realm" --fields id,displayName,providerId,requirement,authenticationConfig --format csv --noquotes; }
row() { rows "$1" | awk -F, -v n="$2" '$2 == n || $3 == n { print; exit }'; }
setreq() {
  local id; id="$(row "$1" "$2" | cut -d, -f1)"
  [[ -n "$id" ]] || { echo "missing step $2 in $1" >&2; exit 1; }
  k update "authentication/flows/$(enc "$1")/executions" -r "$realm" -b "{\"id\":\"$id\",\"requirement\":\"$3\"}" >/dev/null
}

if [[ -z "$(row "$parent" "$sub")" ]]; then
  k create "authentication/flows/$(enc "$parent")/executions/flow" -r "$realm" -s "alias=$sub" -s provider=registration-page-form -s type=basic-flow \
    -s "description=A one-time code for anyone who has set one up (platform admins must)" >/dev/null
  echo "added the $sub step"
fi
setreq "$parent" "$sub" CONDITIONAL
# After the password, never before it: move it down until it is the last step at its level.
for _ in 1 2 3 4 5; do
  last="$(k get "authentication/flows/$(enc "$parent")/executions" -r "$realm" --fields displayName,level --format csv --noquotes | awk -F, '$2 == 0 { n = $1 } END { print n }')"
  [[ "$last" == "$sub" ]] && break
  k create "authentication/executions/$(row "$parent" "$sub" | cut -d, -f1)/lower-priority" -r "$realm" -b '{}' >/dev/null
done
for p in conditional-user-configured auth-otp-form; do
  if [[ -z "$(row "$sub" "$p")" ]]; then
    k create "authentication/flows/$(enc "$sub")/executions/execution" -r "$realm" -s "provider=$p" >/dev/null
    echo "added $p"
  fi
  setreq "$sub" "$p" REQUIRED
done
otp="$(row "$sub" auth-otp-form)"
if [[ -z "$(printf '%s' "$otp" | cut -d, -f5)" ]]; then
  k create "authentication/executions/$(printf '%s' "$otp" | cut -d, -f1)/config" -r "$realm" -s alias=otp-amr \
    -s 'config."default.reference.value"=otp' -s 'config."default.reference.maxAge"=28800' >/dev/null
  echo "marked the one-time code as amr otp"
fi

for client in ums-signup claude-ums-mcp; do
  cid="$(k get clients -r "$realm" -q "clientId=$client" --fields id --format csv --noquotes | head -1)"
  [[ -n "$cid" ]] || { echo "no client $client (skipped)"; continue; }
  if ! k get "clients/$cid/protocol-mappers/models" -r "$realm" | grep -q '"oidc-amr-mapper"'; then
    k create "clients/$cid/protocol-mappers/models" -r "$realm" -s name=amr -s protocol=openid-connect -s protocolMapper=oidc-amr-mapper \
      -s 'config."access.token.claim"=true' -s 'config."id.token.claim"=true' -s 'config."introspection.token.claim"=true' >/dev/null
    echo "added the amr mapper to $client"
  fi
done
echo "Two-step sign-in is set up in realm $realm."
