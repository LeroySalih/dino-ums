#!/usr/bin/env bash
# Gives UMS the same email settings Keycloak already uses (Realm settings, Email:
# Resend), so UMS can send school invitations. Copies host, port, user,
# password and sender from Keycloak's database into .env as UMS_SMTP_*, then
# restarts ums. Nothing is printed except the host and sender.
# Run from deploy/. Safe to run again (for example after changing Keycloak's email settings).
set -euo pipefail
cd "$(dirname "$0")/.."
realm="${REALM:-mrsalih}"
[[ -f .env ]] || { echo "No .env here; run from deploy/." >&2; exit 1; }

rows="$(docker compose exec -T postgres psql -U postgres -d keycloak -At -F $'\t' -v realm="$realm" <<'SQL'
select c.name, c.value from realm_smtp_config c join realm r on r.id = c.realm_id where r.name = :'realm';
SQL
)"
get() { printf '%s\n' "$rows" | awk -F'\t' -v k="$1" '$1 == k { sub(/^[^\t]*\t/, ""); print; exit }'; }
host="$(get host)"; port="$(get port)"; user="$(get user)"; pass="$(get password)"
from="$(get from)"; name="$(get fromDisplayName)"; ssl="$(get ssl)"
[[ -n "$host" && -n "$from" ]] || { echo "Keycloak has no email settings for realm $realm (Realm settings, Email)." >&2; exit 1; }
[[ "$pass" == '**********' || "$pass" == '${vault.'* ]] && { echo "Keycloak's SMTP password is not stored in its database (vault?). Set UMS_SMTP_PASSWORD in .env by hand." >&2; exit 1; }
[[ -n "$port" ]] || { [[ "$ssl" == true ]] && port=465 || port=587; }
sender="$from"; [[ -n "$name" ]] && sender="$name <$from>"

setenv() {
  local k="$1" v="$2" tmp
  tmp="$(mktemp)"
  grep -vE "^$k=" .env > "$tmp" || true
  printf '%s=%s\n' "$k" "$v" >> "$tmp"
  cat "$tmp" > .env; rm -f "$tmp"
}
setenv UMS_SMTP_HOST "$host"
setenv UMS_SMTP_PORT "$port"
setenv UMS_SMTP_USER "$user"
setenv UMS_SMTP_PASSWORD "$pass"
setenv UMS_SMTP_FROM "$sender"
chmod 600 .env
docker compose up -d ums >/dev/null
echo "UMS now sends email through $host:$port as $sender (copied from Keycloak)."
