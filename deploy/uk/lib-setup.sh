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

# A temporary Keycloak admin client, made with Keycloak's own recovery command while Keycloak is
# stopped (about a minute; nobody can sign in meanwhile), so no admin password is ever typed. The
# script that uses it removes it at the end. Keycloak is started again even if this fails.
# Sets UK_SETUP_CLIENT and UK_SETUP_SECRET.
uk_temp_admin() {
  local rc=0
  UK_SETUP_CLIENT="setup-$(openssl rand -hex 4)"
  UK_SETUP_SECRET="$(openssl rand -hex 24)"
  dc stop keycloak >/dev/null
  KC_SETUP_SECRET="$UK_SETUP_SECRET" dc run --rm --no-deps -e KC_SETUP_SECRET keycloak \
    bootstrap-admin service --client-id "$UK_SETUP_CLIENT" --client-secret:env=KC_SETUP_SECRET --optimized >/dev/null || rc=$?
  dc start keycloak >/dev/null
  kc_ready
  return "$rc"
}

# Keycloak: the dashboard's client, the admins and email (keycloak-setup.sh, inside the container).
uk_keycloak_setup() {
  uk_temp_admin || return 1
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

# Apps that sign in through this UMS (add-app.sh). UK_APPS holds one line per app, tab separated:
#   code  client id  hostname  name  purpose  data used
# and UK_APP_SECRETS their client secrets in the same order, on one line with spaces between.
# Safe to run again.
uk_apps_keycloak() {
  uk_temp_admin || return 1
  { printf '%s\n%s\n' "$UK_SETUP_SECRET" "$UK_APP_SECRETS"
    cat "$UK_DIR/keycloak-app.sh"; } | dc exec -T \
    -e SETUP_CLIENT="$UK_SETUP_CLIENT" -e REALM=mrsalih -e APPS="$UK_APPS" \
    keycloak bash -c 'read -r SETUP_SECRET; read -r SECRETS; export SETUP_SECRET SECRETS; exec bash -s'
}

# UMS: each app is on the approved list, so school admins can switch it on, and asks to read
# pupils' basic and sign-in details, as the apps in Saudi Arabia do (migration 024). Without that
# request a school could not let it see names. An app UMS already has keeps its settings.
uk_apps_ums() {
  dc exec -T -e APPS="$UK_APPS" ums node --input-type=module - <<'JS'
import { pool } from "/app/src/db.js";
import { createApp } from "/app/src/apps.js";
import { setAppScopes } from "/app/src/access.js";
let bad = 0;
for (const line of process.env.APPS.split("\n")) {
  const [code, client, host, name, purpose, dataUsed] = line.split("\t");
  const have = (await pool.query("select keycloak_client_id, approved from app where code = $1", [code])).rows[0];
  if (!have) {
    await createApp(pool, { code, name, keycloak_client_id: client, return_url: `https://${host}/`, approved: true, purpose, data_used: dataUsed });
    console.log(`UMS: app ${code} registered and approved`);
  } else if (have.keycloak_client_id !== client) {
    console.log(`UMS: app ${code} uses the Keycloak client ${have.keycloak_client_id}, not ${client}: sort that out at /admin/apps`);
    bad = 1;
    continue;
  } else console.log(`UMS: app ${code} already registered${have.approved ? "" : ", but NOT approved: approve it at /admin/apps"}`);
  if (!(await pool.query("select 1 from app_scope where app_code = $1", [code])).rowCount) {
    await setAppScopes(pool, { appCode: code, scopes: ["basic", "sign_in"].map((field_group) => ({ field_group, actions: ["read"] })), actor: { via: "add-app" } });
    console.log(`UMS: ${code} asks to read pupils' basic and sign-in details (each school decides)`);
  }
}
await pool.end();
process.exitCode = bad;
JS
}
