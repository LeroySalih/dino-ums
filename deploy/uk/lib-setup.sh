# Keycloak and UMS set-up shared by deploy/uk/2-install.sh and scripts/release-test.sh (which
# runs it against the release-test stack, so CI checks it on every change). Source it, then call
# uk_keycloak_setup and uk_ums_setup. Nothing here prints a secret.
#
# The caller defines:
#   dc        runs `docker compose` for the stack (no sudo: KC_SETUP_SECRET must reach it)
#   kc_ready  waits until Keycloak answers again after a restart
# and sets (not exported anywhere but stdin and the container):
#   DASH_SECRET ADMIN_PW KC_ADMIN_PW SMTP_PW               secrets
#   ADMIN_EMAIL KC_ADMIN_USER ORG_NAME DASHBOARD_URL       settings
#   SMTP_HOST SMTP_PORT SMTP_USER SMTP_FROM                email (SMTP_HOST empty: leave it)
UK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Keycloak: a temporary admin client made with Keycloak's own recovery command while Keycloak is
# stopped (so no admin password is ever typed), then keycloak-setup.sh inside the container does
# the work and removes that client. Sets UK_SETUP_CLIENT and UK_SETUP_SECRET (for the release
# test to check the client is gone).
uk_keycloak_setup() {
  UK_SETUP_CLIENT="setup-$(openssl rand -hex 4)"
  UK_SETUP_SECRET="$(openssl rand -hex 24)"
  dc stop keycloak >/dev/null
  KC_SETUP_SECRET="$UK_SETUP_SECRET" dc run --rm --no-deps -e KC_SETUP_SECRET keycloak \
    bootstrap-admin service --client-id "$UK_SETUP_CLIENT" --client-secret:env=KC_SETUP_SECRET --optimized >/dev/null
  dc up -d keycloak >/dev/null
  kc_ready
  local from_addr from_name
  from_addr="$(sed -nE 's/.*<([^>]+)>.*/\1/p' <<<"${SMTP_FROM:-}")"; from_addr="${from_addr:-${SMTP_FROM:-}}"
  from_name="$(sed -nE 's/^ *([^<]*[^< ]) *<.*/\1/p' <<<"${SMTP_FROM:-}")"
  { printf '%s\n' "$UK_SETUP_SECRET" "$DASH_SECRET" "$ADMIN_PW" "$KC_ADMIN_PW" "${SMTP_PW:-}"
    cat "$UK_DIR/keycloak-setup.sh"; } | dc exec -T \
    -e SETUP_CLIENT="$UK_SETUP_CLIENT" -e REALM=mrsalih -e ORG_NAME="$ORG_NAME" -e DASHBOARD_URL="$DASHBOARD_URL" \
    -e ADMIN_EMAIL="$ADMIN_EMAIL" -e KC_ADMIN_USER="$KC_ADMIN_USER" \
    -e SMTP_HOST="${SMTP_HOST:-}" -e SMTP_PORT="${SMTP_PORT:-587}" -e SMTP_USER="${SMTP_USER:-}" \
    -e SMTP_FROM_ADDR="$from_addr" -e SMTP_FROM_NAME="$from_name" \
    keycloak bash -c 'read -r SETUP_SECRET; read -r DASH_SECRET; read -r ADMIN_PW; read -r KC_ADMIN_PW; read -r SMTP_PW
      export SETUP_SECRET DASH_SECRET ADMIN_PW KC_ADMIN_PW SMTP_PW; exec bash -s'
}

# UMS: the admin login becomes site admin (keycloak-setup.sh made it), and the dashboard is
# registered as an approved app. Safe to run again.
uk_ums_setup() {
  dc exec -T ums node scripts/make-platform-admin.js "$ADMIN_EMAIL"
  dc exec -T -e DASHBOARD_URL="$DASHBOARD_URL/" ums node --input-type=module - <<'JS'
import { pool } from "/app/src/db.js";
import { createApp } from "/app/src/apps.js";
const have = await pool.query("select 1 from app where code = 'dino-webhook'");
if (have.rowCount) console.log("UMS: app dino-webhook already registered");
else {
  await createApp(pool, {
    code: "dino-webhook", name: "DINO deploys", keycloak_client_id: "dino-webhook",
    return_url: process.env.DASHBOARD_URL, approved: true,
    purpose: "Deploy dashboard for this installation's servers (site admins only).",
    data_used: "The signed-in site admin's account id and email; no school or pupil data.",
  });
  console.log("UMS: app dino-webhook registered and approved");
}
await pool.end();
JS
}
