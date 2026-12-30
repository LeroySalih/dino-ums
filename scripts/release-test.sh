#!/usr/bin/env bash
# Everything a change to UMS must pass before it is merged. The "Tests" check
# (.github/workflows/tests.yml) runs it on every pull request into main and on main itself, and the
# dashboard allows Approve only once it passed on the commit going live.
#
# 1. The UMS tests (testbed/ums, node --test) against a throwaway PostgreSQL.
# 2. The live compose file, the preview's and both Caddyfiles parse.
# 3. The live images (deploy/docker-compose.yml) built from this commit and started on an empty
#    database with made-up secrets: Keycloak imports the live realm, UMS applies every migration,
#    then a smoke test (health, schema, Keycloak's realm and sign-in page, refusals without a token,
#    the admin connector, the first site admin from .env, the lock after 5 wrong tries).
# 4. The UK set-up steps (deploy/uk/lib-setup.sh) run twice on that stack and checked.
#    Then deploy/uk/add-app.sh, twice, for two made-up apps.
#    Then a backup and a restore, version 1.0's server upgraded to this commit, and an app's own database with its logins (deploy/preview/app-database.sh).
# 5. Our ntfy server (deploy/ntfy/install.sh) set up twice behind a throwaway Caddy and checked.
# 6. The Caddy and ntfy update script for prod-uk (deploy/uk/update-images.sh): a good update, and bad ones undone.
# 7. The 30-day limit on prod-uk's logs (deploy/uk/limit-logs.sh), on a real container's log and made-up system logs.
# 8. On GitHub only: the whole preview (scripts/preview.sh), with two made-up previews signing in through it.
#
# Needs Docker with the compose plugin; no secrets and no Node on the machine itself. Runs as its
# own compose project (ums-release-test, images tagged :release-test, no published ports), so it can
# run beside a live or preview UMS without touching either. Everything is removed at the end
# (KEEP_STACK=1 leaves the stack up to look at a failure). Exits non-zero on any failure.
# Docker Hub images can be swapped for a mirror: PG_IMAGE, NODE_IMAGE, CADDY_IMAGE, KEYCLOAK_IMAGE.
set -euo pipefail
cd "$(dirname "$0")/.."
root="$PWD"
project=ums-release-test
PG_IMAGE="${PG_IMAGE:-postgres:16-alpine}"
NODE_IMAGE="${NODE_IMAGE:-node:22-alpine}"
CADDY_IMAGE="${CADDY_IMAGE:-caddy:2.11-alpine}"

work="$(mktemp -d)"
net="$project-net"
compose() { docker compose -p "$project" --env-file "$work/.env" -f deploy/docker-compose.yml -f deploy/release-test.compose.yml "$@"; }
cleanup() {
  local code=$?
  if [[ $code -ne 0 ]]; then
    echo "== Release test FAILED; last logs:"
    compose logs --tail 60 keycloak ums ums-mcp 2>/dev/null || true
  fi
  if [[ "${KEEP_STACK:-}" == 1 ]]; then
    echo "KEEP_STACK=1: left up. Remove with: docker compose -p $project down -v; docker rm -f $project-pg; docker network rm $net"
  else
    compose down -v --remove-orphans >/dev/null 2>&1 || true
    docker rm -f "$project-pg" >/dev/null 2>&1 || true
    docker network rm "$net" >/dev/null 2>&1 || true
    rm -rf "$work"
  fi
  exit $code
}
trap cleanup EXIT
step() { printf '\n== %s\n' "$*"; }
ok() { echo "OK  $*"; }
fail() { echo "FAILED  $*"; exit 1; }

# Made-up settings: .invalid names that can never resolve, random passwords.
rnd() { LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 32 || true; }
cat >"$work/.env" <<EOF
AUTH_DOMAIN=auth.release-test.invalid
UMS_DOMAIN=ums.release-test.invalid
ACME_EMAIL=release-test@example.invalid
DINO_URL=https://dino.release-test.invalid
POSTGRES_PASSWORD=$(rnd)
KEYCLOAK_DB_PASSWORD=$(rnd)
UMS_DB_PASSWORD=$(rnd)
KC_BOOTSTRAP_ADMIN_PASSWORD=$(rnd)
UMS_BACKEND_CLIENT_SECRET=$(rnd)
DINO_CLIENT_SECRET=$(rnd)
CLAUDE_MCP_CLIENT_SECRET=$(rnd)
UMS_SIGNUP_CLIENT_SECRET=$(rnd)
UMS_FIELD_KEYS=k1:$(head -c 32 /dev/urandom | base64)
UMS_BOOTSTRAP_ADMIN_EMAIL=first-admin@release-test.invalid
UMS_BOOTSTRAP_ADMIN_PASSWORD=$(rnd)
BACKUP_DIR=$work/backups
APPS_DB_NETWORK=$project-apps-db
${KEYCLOAK_IMAGE:+KEYCLOAK_IMAGE=$KEYCLOAK_IMAGE}
EOF

# ---------------------------------------------------------------- 1. unit tests
step "Server scripts (deploy/uk, deploy/scripts) parse"
for f in deploy/uk/*.sh deploy/scripts/*.sh deploy/preview/*.sh deploy/postgres/*.sh; do bash -n "$f" || fail "$f"; done
ok "$(ls deploy/uk/*.sh | wc -l) scripts"

step "The off-server copy's 14 days, and the practice restore's block (deploy/uk/restore-test.sh)"
bash deploy/uk/restore-test.sh || fail "deploy/uk/restore-test.sh"

step "A deploy that starts slowly, fails or goes back (scripts/deploy.sh)"
bash scripts/release-test/deploy-script.sh || fail "scripts/release-test/deploy-script.sh"

step "UMS tests (testbed/ums) on a throwaway PostgreSQL"
docker rm -f "$project-pg" >/dev/null 2>&1 || true
docker network create "$net" >/dev/null 2>&1 || true
docker run -d --name "$project-pg" --network "$net" --network-alias pg -e POSTGRES_PASSWORD=postgres "$PG_IMAGE" >/dev/null
for _ in $(seq 60); do docker exec "$project-pg" pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1 && break; sleep 1; done
docker exec "$project-pg" psql -q -U postgres -h 127.0.0.1 -c "create database ums_test" >/dev/null
# A copy of the code, so node_modules from the machine (or another platform) never get in.
# The whole repo goes in (the tests also read docs/), without .git or any node_modules.
docker run --rm --network "$net" -v "$root:/src:ro" \
  -e UMS_DATABASE_URL=postgres://postgres:postgres@pg:5432/ums_test "$NODE_IMAGE" \
  sh -ec 'mkdir /work && cd /src && tar cf - --exclude=./.git --exclude=node_modules --exclude=./testbed/ums/out --exclude=./testbed/ums/data --exclude=./deploy/backups . | tar xf - -C /work && cd /work/testbed/ums && npm ci --no-audit --no-fund --loglevel=error && npm test'
ok "UMS tests"
docker rm -f "$project-pg" >/dev/null

# ---------------------------------------------------------------- 2. config
step "Config: compose files and Caddyfiles"
compose config -q && ok "deploy/docker-compose.yml (+ release-test.compose.yml)"
cat >"$work/.env.preview" <<EOF
PREVIEW_URL=https://ums-preview.release-test.invalid
PREVIEW_DB_PASSWORD=x
PREVIEW_UMS_DB_PASSWORD=x
PREVIEW_KC_ADMIN_PASSWORD=x
PREVIEW_UMS_BACKEND_SECRET=x
PREVIEW_DINO_SECRET=x
PREVIEW_MCP_SECRET=x
PREVIEW_SIGNUP_SECRET=x
EOF
docker compose -p ums-preview-check --env-file "$work/.env.preview" -f deploy/preview.compose.yml config -q && ok "deploy/preview.compose.yml"
CADDY_IMAGE="$CADDY_IMAGE" bash scripts/release-test/access-log.sh || fail "scripts/release-test/access-log.sh"
# The preview must never be given a live address or live data.
if grep -Eq '(ums|auth)\.mr-salih\.org' deploy/preview.compose.yml deploy/preview/Caddyfile; then fail "the preview names a live address"; fi
if grep -Eq 'image: dino-ums/[a-z-]+:local' deploy/preview.compose.yml; then fail "the preview uses the live image tags (:local)"; fi
ok "the preview has its own image tags and no live address"
# A backup made with a newer Postgres than the database's can't be restored into it.
db_pg="$(grep -oE 'image: postgres:[0-9]+' deploy/docker-compose.yml | grep -oE '[0-9]+$' || true)"
backup_pg="$(grep -oE '^FROM postgres:[0-9]+' deploy/backup/Dockerfile | grep -oE '[0-9]+$' || true)"
[[ -n "$db_pg" && "$db_pg" == "$backup_pg" ]] || fail "the backup tool is on Postgres ${backup_pg:-?}, the database on ${db_pg:-?}: move both together"
ok "the backup tool and the database are both on Postgres $db_pg"
docker run --rm -e AUTH_DOMAIN=auth.release-test.invalid -e UMS_DOMAIN=ums.release-test.invalid \
  -e ACME_EMAIL=release-test@example.invalid -e KC_ADMIN_ALLOW_IPS=127.0.0.1/32 \
  -v "$root/deploy/Caddyfile:/etc/caddy/Caddyfile:ro" "$CADDY_IMAGE" caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1 \
  && ok "deploy/Caddyfile" || fail "deploy/Caddyfile does not validate"
docker run --rm -v "$root/deploy/preview/Caddyfile:/etc/caddy/Caddyfile:ro" "$CADDY_IMAGE" \
  caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1 && ok "deploy/preview/Caddyfile" || fail "deploy/preview/Caddyfile does not validate"

# ---------------------------------------------------------------- 3. live images, empty database
step "Building the live images from this commit (:release-test)"
compose build keycloak ums ums-mcp backup

step "Starting them on an empty database"
compose up -d --wait --wait-timeout 600 postgres keycloak ums ums-mcp
ok "postgres, keycloak, ums and ums-mcp are healthy"

step "Smoke test"
# HTTP from inside the ums container (no published ports): prints "<status> <location>" then the body.
http() {
  compose exec -T ums node -e '
    fetch(process.argv[1], { redirect: "manual" }).then(async (r) => {
      console.log(r.status, r.headers.get("location") ?? "-"); console.log(await r.text());
    }, (e) => { console.log(0, "-"); console.log(String(e)); });' "$1"
}
expect() { # url status [text in the body or location]
  local out status; out="$(http "$1")"; status="$(head -1 <<<"$out" | cut -d' ' -f1)"
  [[ "$status" == "$2" ]] || fail "$1 -> $status (wanted $2)"
  [[ -z "${3:-}" ]] || grep -qF -- "$3" <<<"$out" || fail "$1: no \"$3\" in the answer"
  ok "$1 -> $status${3:+ ($3)}"
}
# The live Keycloak healthcheck greps for "UP", which its not-ready answer also holds (one check
# inside it is UP), so "healthy" can come before the realm import ends. Wait for the realm itself.
kc_discovery=http://keycloak:8080/realms/mrsalih/.well-known/openid-configuration
for _ in $(seq 100); do out="$(http "$kc_discovery")"; [[ "$(head -1 <<<"$out" | cut -d' ' -f1)" == 200 ]] && break; sleep 3; done
newest="$((cd testbed/ums/migrations && ls -- *.sql) | sort | tail -1)"
expect http://127.0.0.1:4000/health 200 "\"schema\":\"$newest\""
expect http://127.0.0.1:4000/.well-known/jwks.json 200 '"keys"'
expect http://127.0.0.1:4000/v1/me 401
expect http://127.0.0.1:4000/v1/admin/schools 401
expect http://keycloak:8080/realms/mrsalih/.well-known/openid-configuration 200 '"issuer":"https://auth.release-test.invalid/realms/mrsalih"'
out="$(http http://127.0.0.1:4000/account/sign-in)"; login="$(head -1 <<<"$out" | cut -d' ' -f2)"
[[ "$login" == https://auth.release-test.invalid/realms/mrsalih/protocol/openid-connect/auth\?* ]] \
  || fail "/account/sign-in does not send people to Keycloak (location: $login)"
ok "/account/sign-in -> Keycloak"
expect "http://keycloak:8080${login#https://auth.release-test.invalid}" 200 'kc-form-login'
# The app's name (its Keycloak client's Name) is the sign-in page's title, not the small line above it.
expect "http://keycloak:8080${login#https://auth.release-test.invalid}" 200 '<h1 id="kc-page-title" class="kp-title">Signing in to mr-salih.org</h1>'
# Export links sign in through ums-export (password + authenticator app code, GDPR day 4): the
# live realm file must have it, and its sign-in page must open.
out="$(http http://127.0.0.1:4000/account/confirm?next=/account)"; confirm="$(head -1 <<<"$out" | cut -d' ' -f2)"
[[ "$confirm" == *client_id=ums-export* ]] || fail "/account/confirm does not use the ums-export client (location: $confirm)"
expect "http://keycloak:8080${confirm#https://auth.release-test.invalid}" 200 'kc-form-login'
# The heartbeat: UMS writes one as it starts, and /health shows it.
expect http://127.0.0.1:4000/health 200 '"last_heartbeat_at":"'
expect http://ums-mcp:4100/health 200 '"ok":true'
expect http://ums-mcp:4100/mcp 401

post() { # url form-body -> "<status> <error_description or ->"
  compose exec -T ums node -e '
    fetch(process.argv[1], { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: process.argv[2] })
      .then(async (r) => { const j = await r.json().catch(() => ({})); console.log(r.status, j.error_description ?? "-"); }, () => console.log(0, "-"));' "$1" "$2"
}
# The first site admin from .env (UMS_BOOTSTRAP_ADMIN_*, testbed/ums/src/platformadmin.js).
site_admins() { compose exec -T postgres psql -U postgres -d ums -tAc "select coalesce(string_agg(email, ','), '') from account where is_platform_admin" | tr -d '[:space:]'; }
first_admin=first-admin@release-test.invalid
first_pw="$(grep '^UMS_BOOTSTRAP_ADMIN_PASSWORD=' "$work/.env" | cut -d= -f2-)"
for _ in $(seq 60); do [[ "$(site_admins)" == "$first_admin" ]] && break; sleep 2; done
[[ "$(site_admins)" == "$first_admin" ]] || fail "the site admin is '$(site_admins)', not the one in .env"
# The right password answers "not fully set up" (new password and one-time code still due).
out="$(post http://keycloak:8080/realms/mrsalih/protocol/openid-connect/token "grant_type=password&client_id=admin-cli&username=$first_admin&password=$first_pw")"
[[ "$out" == *"not fully set up"* ]] || fail "the first site admin's password is not the one in .env ($out)"
compose restart ums >/dev/null
compose up -d --wait --wait-timeout 120 ums
for _ in $(seq 30); do compose logs ums | grep -q 'there is a site admin already' && break; sleep 1; done
logs="$(compose logs ums)"
grep -q 'there is a site admin already' <<<"$logs" || fail "a second start does not leave the site admin alone"
if grep -qF -e "$first_pw" -e "$first_admin" <<<"$logs"; then fail "the UMS log shows the first site admin's address or password"; fi
ok "first site admin made from .env, set-up due at first sign-in, left alone on the next start"

# 5 wrong tries lock a sign-in (design rule 25), tried on this Keycloak.
compose exec -T ums sh -c 'cat >/tmp/pin-lock.mjs && node /tmp/pin-lock.mjs "$1" http://keycloak:8080 pin class username email' _ "$login" <scripts/release-test/pin-lock.mjs \
  || fail "5 wrong tries do not lock every way to sign in"
ok "5 wrong tries lock a pupil card, a class code, a username and an email sign-in"

# An account we suspended because the child is under 13 says so, after the right password only.
compose exec -T ums sh -c 'cat >/tmp/suspended-account.mjs && node /tmp/suspended-account.mjs "$1" http://keycloak:8080' _ "$login" <scripts/release-test/suspended-account.mjs \
  || fail "a suspended under-13 account doesn't sign in, or doesn't answer, as it should"
ok "a suspended under-13 account shows why after the right password, and to nobody else"

# An email address the school recorded for a pupil is for contact, not for signing in.
compose exec -T ums sh -c 'cat >/tmp/contact-email.mjs && node /tmp/contact-email.mjs "$1" http://keycloak:8080' _ "$login" <scripts/release-test/contact-email.mjs \
  || fail "a pupil's recorded email address doesn't behave as contact only"
ok "a pupil's recorded email address doesn't sign in; the username, and a login that is an address, do"

# ---------------------------------------------------------------- 4. the UK set-up scripts
# deploy/uk/2-install.sh's Keycloak and UMS steps (deploy/uk/lib-setup.sh), run twice on this
# stack as on a new server: the dashboard's client, the admins, email, the app. Checks the
# result and that nothing printed a secret.
step "UK set-up scripts (deploy/uk/lib-setup.sh), twice"
# These restart Keycloak, so give the realm an older server's sign-in time limit first: the start must
# bring it to 2 hours (SignInTimeLimit.java). The same for saved events:
# kept for ever, no admin events or lockouts, and UMS can't read them (SavedEvents.java).
kc_sql() { compose exec -T postgres psql -U postgres -d keycloak -tAc "$1" | tr -d '[:space:]'; }
kc_sql "update realm set sso_idle_timeout = 3600, remember_me = true, events_expiration = 0, admin_events_enabled = false where name in ('mrsalih', 'master')" >/dev/null
kc_sql "delete from realm_enabled_event_types where value like '%LOCKOUT%'" >/dev/null
kc_sql "delete from user_role_mapping where role_id in (select id from keycloak_role where name = 'view-events')" >/dev/null
# shellcheck source=deploy/uk/lib-setup.sh
. deploy/uk/lib-setup.sh
dc() { compose "$@"; }
kc_ready() { for _ in $(seq 100); do [[ "$(http "$kc_discovery" | head -1 | cut -d' ' -f1)" == 200 ]] && return 0; sleep 3; done; fail "Keycloak did not come back"; }
DASH_SECRET="$(rnd)"; ADMIN_PW="Uk-$(rnd)"; KC_ADMIN_PW="Kc-$(rnd)"; SMTP_PW="Smtp-$(rnd)"
ADMIN_EMAIL=uk-admin@release-test.invalid; KC_ADMIN_USER=keycloak-admin; ORG_NAME=release-test.invalid
DASHBOARD_URL=https://dashboard.release-test.invalid
SMTP_HOST=smtp.release-test.invalid; SMTP_PORT=587; SMTP_USER=mailer; SMTP_FROM="release-test.invalid <no-reply@release-test.invalid>"
bootstrap_pw="$(grep '^KC_BOOTSTRAP_ADMIN_PASSWORD=' "$work/.env" | cut -d= -f2-)"
for run in 1 2; do
  log="$work/uk-setup-$run.log"
  if ! { uk_keycloak_setup && uk_ums_setup; } >"$log" 2>&1; then cat "$log"; fail "UK set-up, run $run"; fi
  sed 's/^/   /' "$log"
  for secret in "$UK_SETUP_SECRET" "$DASH_SECRET" "$ADMIN_PW" "$KC_ADMIN_PW" "$SMTP_PW" "$bootstrap_pw"; do
    grep -qF -- "$secret" "$log" && fail "UK set-up run $run printed a secret"
  done
  ok "UK set-up run $run, no secret printed"
done
grep -q "already registered" "$work/uk-setup-2.log" || fail "the second run registered the app again"
limit="$(kc_sql "select sso_idle_timeout || '/' || remember_me from realm where name = 'mrsalih'")"
[[ "$limit" == 7200/false ]] || fail "after a restart the sign-in time limit is '$limit', not 2 hours without Remember me"
ok "a server that already exists gets the 2-hour sign-in limit when Keycloak starts"
# ...and UMS has copied them into its audit log first: the lockouts above, and the changes the set-up scripts just made.
audit_sql() { compose exec -T postgres psql -U postgres -d ums -tAc "$1" | tr -d '[:space:]'; }
for _ in $(seq 60); do
  copied="$(audit_sql "select (count(*) filter (where action = 'keycloak.user_disabled_by_temporary_lockout') > 0) || '/' || (count(*) filter (where action = 'keycloak.admin_change' and flag = 'high') > 0) from audit_log")"
  [[ "$copied" == true/true ]] && break; sleep 3
done
[[ "$copied" == true/true ]] || fail "UMS did not copy Keycloak's lockouts and admin changes into the audit log ($copied)"
for _ in $(seq 40); do
  console="$(audit_sql "select count(*) > 0 from audit_log where action = 'keycloak.console_admin_change' and flag = 'high'")"
  [[ "$console" == t ]] && break; sleep 3
done
[[ "$console" == t ]] || fail "UMS did not copy the changes to Keycloak's own admins into the audit log"
[[ "$(audit_sql "select count(*) from audit_log l where source_id is not null and l::text ~* 'zzlock|release-test.invalid|keycloak-admin'")" == 0 ]] || fail "the copied events hold a username or an email address"
ok "Keycloak's sign-in and admin events are copied into the audit log, without usernames"
# Keycloak deletes events after 30 days only once UMS says they are copied, on a server that kept them for ever.
for _ in $(seq 60); do
  expiry="$(kc_sql "select min(events_expiration) || '/' || max(events_expiration) || '/' || bool_and(events_enabled and admin_events_enabled) from realm where name in ('mrsalih', 'master')")"
  [[ "$expiry" == 2592000/2592000/true ]] && break; sleep 3
done
[[ "$expiry" == 2592000/2592000/true ]] || fail "after the copy Keycloak's events are '$expiry', not saved for 30 days in both realms"
ok "a server that already exists deletes sign-in events after 30 days, once they are copied"
kc=http://keycloak:8080/realms
auth="$kc/mrsalih/protocol/openid-connect/auth?client_id=dino-webhook&response_type=code&scope=openid&redirect_uri=https%3A%2F%2Fdashboard.release-test.invalid%2Fcallback"
expect "$auth&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256" 200 'kc-form-login'
[[ "$(http "$auth" | head -1 | cut -d' ' -f1)" != 200 ]] || fail "dino-webhook signs in without PKCE"
ok "dino-webhook client: sign-in page with PKCE, refused without"
token="$kc/master/protocol/openid-connect/token"
out="$(post "$token" "grant_type=password&client_id=admin-cli&username=bootstrap-admin&password=$bootstrap_pw")"
[[ "$out" == 4* ]] || fail "bootstrap-admin still signs in ($out)"
out="$(post "$token" "grant_type=client_credentials&client_id=$UK_SETUP_CLIENT&client_secret=$UK_SETUP_SECRET")"
[[ "$out" == 4* ]] || fail "the temporary setup client still works ($out)"
ok "bootstrap-admin and the temporary setup client are gone"
# Both new logins' passwords work: Keycloak answers "Account is not fully set up" (the one-time
# code set-up is still due), where a wrong password gets "Invalid user credentials".
out="$(post "$kc/mrsalih/protocol/openid-connect/token" "grant_type=password&client_id=admin-cli&username=$ADMIN_EMAIL&password=$ADMIN_PW")"
[[ "$out" == *"not fully set up"* ]] || fail "the site admin's password is not the one in the secrets ($out)"
out="$(post "$token" "grant_type=password&client_id=admin-cli&username=$KC_ADMIN_USER&password=$KC_ADMIN_PW")"
[[ "$out" == *"not fully set up"* ]] || fail "the console admin's password is not the one in the secrets ($out)"
ok "site admin and console admin have the passwords from the secrets, one-time code set-up due"
# 5 wrong passwords lock a console login (ConsoleLock.java). While it is locked even the right one gets "Invalid
# user credentials". A second between tries, because Keycloak also locks for two tries in the same second.
console_try() { post "$token" "grant_type=password&client_id=admin-cli&username=$KC_ADMIN_USER&password=$1"; sleep 1.5; }
for _ in 1 2 3 4; do console_try wrong >/dev/null; done
out="$(console_try "$KC_ADMIN_PW")"
[[ "$out" == *"not fully set up"* ]] || fail "4 wrong passwords already lock the console login ($out)"
console_try wrong >/dev/null
out="$(console_try "$KC_ADMIN_PW")"
[[ "$out" == *"Invalid user credentials"* ]] || fail "5 wrong passwords don't lock the console login ($out)"
ok "5 wrong passwords lock a Keycloak console login, 4 don't"

# deploy/uk/add-app.sh itself, on this stack, for two made-up apps put in place as Add repo does.
step "Connecting apps to sign-in (deploy/uk/add-app.sh), twice"
as_root=(); [[ $EUID -eq 0 ]] || as_root=(sudo -n)
if ! "${as_root[@]}" true 2>/dev/null || ! "${as_root[@]}" node -v >/dev/null 2>&1; then echo "SKIPPED  needs root (or sudo without a password) and Node (GitHub's runner has both)"
else
  app_secrets=()
  for app in app-one app-two; do
    mkdir -p "$work/opt/$app/deploy"
    cat >"$work/opt/$app/deploy/dino-app.json" <<EOF
{ "name": "$app", "installations": { "uk": { "hostname": "$app.release-test.invalid",
  "ums": { "name": "The \"$app\" app", "purpose": "Made up for the release test.", "dataUsed": "Nothing; it's made up." } } } }
EOF
    app_secrets+=("$(rnd)$(rnd)"); printf 'APP_BASE_URL=x\nKEYCLOAK_CLIENT_SECRET=%s\n' "${app_secrets[-1]}" >"$work/opt/$app/.env"
  done
  # The made-up addresses can't be opened, so the script's own last check gets a stand-in for curl.
  printf '#!/bin/sh\necho kc-form-login\n' >"$work/curl"; chmod +x "$work/curl"
  add_app() {
    "${as_root[@]}" env STACK="$work" APPS_DIR="$work/opt" SITE_CURL="$work/curl" COMPOSE_PROJECT_NAME="$project" \
      COMPOSE_ENV_FILES="$work/.env" COMPOSE_FILE="$root/deploy/docker-compose.yml:$root/deploy/release-test.compose.yml" \
      ${KEYCLOAK_IMAGE:+KEYCLOAK_IMAGE="$KEYCLOAK_IMAGE"} bash deploy/uk/add-app.sh "$@"
  }
  if add_app app-one app-missing >"$work/add-app-0.log" 2>&1; then fail "add-app.sh accepts an app that is not on the server"; fi
  grep -q "run Add repo" "$work/add-app-0.log" || { cat "$work/add-app-0.log"; fail "add-app.sh does not say to run Add repo first"; }
  for run in 1 2; do
    log="$work/add-app-$run.log"
    add_app app-one app-two >"$log" 2>&1 || { cat "$log"; fail "add-app.sh, run $run"; }
    sed 's/^/   /' "$log"
    for secret in "${app_secrets[@]}"; do if grep -qF -- "$secret" "$log"; then fail "add-app.sh run $run printed a secret"; fi; done
    grep -q "temporary setup client removed" "$log" || fail "add-app.sh left its temporary Keycloak client"
    ok "add-app.sh run $run, no secret printed"
  done
  grep -q "app-two already registered" "$work/add-app-2.log" || fail "the second run registered the app again"
  n=0
  for app in app-one app-two; do
    auth="$kc/mrsalih/protocol/openid-connect/auth?client_id=$app&response_type=code&scope=openid&redirect_uri=https%3A%2F%2F$app.release-test.invalid%2Fauth%2Fcallback"
    expect "$auth&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256" 200 'kc-form-login'
    # Its own secret gets as far as "Code not valid"; a wrong one is refused as a client.
    code="grant_type=authorization_code&code=x&redirect_uri=x&client_id=$app&client_secret="
    out="$(post "$kc/mrsalih/protocol/openid-connect/token" "$code${app_secrets[n]}")"
    [[ "$out" == *"Code not valid"* ]] || fail "$app: Keycloak does not know the secret in its .env ($out)"
    out="$(post "$kc/mrsalih/protocol/openid-connect/token" "${code}wrong")"
    [[ "$out" == 401* ]] || fail "$app: a wrong secret is accepted ($out)"
    # Its server reads UMS's feed of deleted people with a token of its own (docs/integration/04-api.md).
    out="$(compose exec -T -e APP="$app" -e SECRET="${app_secrets[n]}" ums node --input-type=module - <<'JS'
const body = new URLSearchParams({ grant_type: "client_credentials", client_id: process.env.APP, client_secret: process.env.SECRET });
const t = await (await fetch("http://keycloak:8080/realms/mrsalih/protocol/openid-connect/token", { method: "POST", body })).json();
const r = await fetch("http://localhost:4000/v1/apps/changes?after=0", { headers: { authorization: `Bearer ${t.access_token}` } });
console.log(r.status, t.error ?? "", (await r.text()).slice(0, 200));
JS
)"
    [[ "$out" == 200* ]] || fail "$app can't read UMS's feed of deleted people ($out)"
    n=$((n + 1))
  done
  got="$(compose exec -T postgres psql -U postgres -d ums -tAc "select string_agg(a.code || ':' || a.approved || ':' || a.return_urls[1] || ':' || (select string_agg(s.group_key || array_to_string(s.actions, ','), '+' order by s.group_key) from app_scope s where s.app_code = a.code), ' ' order by a.code) from app a where a.code like 'app-%'")"
  want="app-one:true:https://app-one.release-test.invalid/:basicread+sign_inread app-two:true:https://app-two.release-test.invalid/:basicread+sign_inread"
  [[ "$got" == "$want" ]] || fail "UMS has '$got' for the apps, not '$want'"
  ok "both apps' servers can read UMS's feed of deleted people"
  ok "UMS: both apps approved, asking to read basic and sign-in details only"
fi

# ---------------------------------------------------------------- 5a. a restore
step "The second copy of the backups (deploy/backup/common.sh), with the backup image's own rsync"
compose run --rm -T --no-deps --entrypoint sh -v "$PWD/scripts/release-test/second-copy.sh:/second-copy.sh:ro" backup /second-copy.sh </dev/null || fail "scripts/release-test/second-copy.sh"

step "No backup of an empty or half-restored UMS (deploy/backup/backup.sh)"
bash scripts/release-test/empty-backup.sh || fail "scripts/release-test/empty-backup.sh"

# A real backup, someone deleted after it, and a real restore: they must be gone again before UMS opens
# (GDPR rule 31, deploy/scripts/delete-again.sh). Unencrypted, because it holds only made-up data.
step "Restoring a backup (deploy/scripts/restore.sh): people deleted since then are deleted again"
set +e # so that the first thing to fail in ( ) stops it: "( ) || ..." would carry on
(
  set -e
  export COMPOSE_PROJECT_NAME="$project" COMPOSE_ENV_FILES="$work/.env" BACKUP_DIR="$work/backups" BACKUP_ALLOW_UNENCRYPTED=yes OPEN_SERVICES="ums ums-mcp"
  export COMPOSE_FILE="$root/deploy/docker-compose.yml:$root/deploy/release-test.compose.yml"
  sql() { docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d ums -qtAc "$1"; }
  gone=5eed0000-0000-4000-8000-000000000001 stays=5eed0000-0000-4000-8000-000000000002 family=5eed0000-0000-4000-8000-000000000003
  sql "insert into \"group\" (id, kind, name, country_code) values ('$family', 'school', 'Restore test', 'GB')"
  for p in "$gone" "$stays"; do sql "insert into account (id, keycloak_sub, username) values ('$p', '$p', 'restore-$p'); insert into person (id, account_id, group_id) values ('$p', '$p', '$family')"; done
  sealed="$(docker compose exec -T -e P="$stays" ums node --input-type=module -e 'const { seal } = await import("/app/src/fieldcrypt.js"); console.log(seal("true", { personId: process.env.P, field: "learning_support_plan" }))' </dev/null)"
  sql "insert into pupil_detail (person_id, field_key, value) values ('$stays', 'learning_support_plan', '$sealed')"
  docker compose run --rm -T --no-deps --entrypoint /usr/local/bin/backup.sh backup </dev/null
  sql "delete from person where id = '$gone'; delete from account where id = '$gone'"
  ts="$(ls "$work/backups" | grep -E '^20.*Z$' | tail -1)"
  deploy/scripts/restore.sh "$ts" <<<restore
  docker compose up -d --wait --wait-timeout 300 ums
  [[ "$(sql "select string_agg(id::text, ',') from person where group_id = '$family'")" == "$stays" ]] || { echo "the deleted person is back, or the other one is gone"; exit 1; }
  [[ "$(sql "select count(*) from account where id = '$gone'")" == 0 ]] || { echo "the deleted person's login is back"; exit 1; }
  [[ "$(sql "select max(id) > 1000000 from account_change where person_id = '$gone' and change = 'removed'")" == t ]] || { echo "apps would not be told about the deletion again"; exit 1; }
  [[ "$(sql "select after->>'deleted' from audit_log where action = 'restore.deleted_again'")" == 1 ]] || { echo "the audit log does not say it"; exit 1; }
  # The test restore opens the encrypted field with the server's key, and fails with a wrong key or none.
  docker compose up -d --no-deps backup
  deploy/scripts/verify-backup.sh "$ts" </dev/null | tee "$work/verify.log"
  grep -q "UMS_FIELD_KEYS opens all 1" "$work/verify.log" || { echo "the test restore did not try the key"; exit 1; }
  for keys in "k1:$(head -c 32 /dev/urandom | base64)" ""; do
    if UMS_FIELD_KEYS="$keys" deploy/scripts/verify-backup.sh "$ts" </dev/null >"$work/verify.log" 2>&1; then echo "the test restore passes with a wrong or missing key"; exit 1; fi
    grep -q "^NOT OK" "$work/verify.log" || { cat "$work/verify.log"; echo "the test restore failed for another reason"; exit 1; }
  done
  docker compose rm -sf backup
  # Another login on this Postgres can't open UMS's or Keycloak's database, also after a restore.
  sql "create role restore_test_other login"
  for db in ums keycloak; do
    [[ "$(sql "select has_database_privilege('restore_test_other', '$db', 'connect')")" == f ]] || { echo "after the restore any login can open the $db database"; exit 1; }
  done
  [[ "$(sql "select has_database_privilege('ums', 'ums', 'connect') and has_database_privilege('keycloak', 'keycloak', 'connect')")" == t ]] || { echo "UMS or Keycloak can't open its own database"; exit 1; }
  sql "drop role restore_test_other"
  docker compose run --rm -T --no-deps --entrypoint sh backup -c 'find /backups -mindepth 1 -delete' </dev/null
) >"$work/restore.log" 2>&1
rc=$?; set -e
[[ $rc -eq 0 ]] || { cat "$work/restore.log"; fail "the restore"; }
grep -q "Deleted again: 1" "$work/restore.log" || { cat "$work/restore.log"; fail "the restore does not say who it deleted again"; }
ok "someone deleted after the backup is deleted again, and nobody else"
ok "the test restore says whether the server's key opens the encrypted fields"
ok "after a restore only UMS and Keycloak can open their own databases"

# ---------------------------------------------------------------- 5c. the upgrade of the live server
step "Version 1.0's server upgraded to this commit, then restored on a new server"
bash scripts/release-test/upgrade.sh "$work/upgrade" || fail "scripts/release-test/upgrade.sh"

# ---------------------------------------------------------------- 5b. an app's own database
step "An app's own database on UMS's Postgres, on the preview and live, each on a throwaway one"
bash scripts/release-test/app-database.sh || fail "scripts/release-test/app-database.sh"

# ---------------------------------------------------------------- 5. our ntfy server
step "ntfy (deploy/ntfy/install.sh), twice, behind a throwaway Caddy"
if [[ $EUID -ne 0 ]] && ! sudo -n true 2>/dev/null; then echo "SKIPPED  needs root or sudo without a password (GitHub's runner has it)"
elif docker inspect ntfy >/dev/null 2>&1; then echo "SKIPPED  an ntfy container already runs on this machine"
else CADDY_IMAGE="$CADDY_IMAGE" bash deploy/ntfy/test.sh || fail "deploy/ntfy/test.sh"; fi

# ---------------------------------------------------------------- 6. updating Caddy and ntfy on prod-uk
step "Caddy and ntfy updates on prod-uk (deploy/uk/update-images.sh), on a throwaway stack"
if [[ $EUID -ne 0 ]] && ! sudo -n true 2>/dev/null; then echo "SKIPPED  needs root or sudo without a password (GitHub's runner has it)"
elif docker inspect ntfy >/dev/null 2>&1; then echo "SKIPPED  an ntfy container already runs on this machine"
else CADDY_IMAGE="$CADDY_IMAGE" bash deploy/uk/update-images-test.sh || fail "deploy/uk/update-images-test.sh"; fi

# ---------------------------------------------------------------- 7. logs kept for 30 days on prod-uk
step "Logs kept for 30 days on prod-uk (deploy/uk/limit-logs.sh)"
if [[ $EUID -ne 0 ]] && ! sudo -n true 2>/dev/null; then echo "SKIPPED  needs root or sudo without a password (GitHub's runner has it)"
else NODE_IMAGE="$NODE_IMAGE" bash deploy/uk/limit-logs-test.sh || fail "deploy/uk/limit-logs-test.sh"; fi

# ---------------------------------------------------------------- 8. the whole preview, with other previews signing in
# scripts/preview.sh itself, sized as on a small server (prev-uk), then connect-apps.sh again. Only on
# GitHub's runner: the preview's names are fixed, so elsewhere it could meet a real one.
step "The preview (scripts/preview.sh), with two made-up previews signing in through it"
if [[ "${GITHUB_ACTIONS:-}" != true ]]; then echo "SKIPPED  runs only on GitHub's runner"
else
  compose down -v --remove-orphans >/dev/null 2>&1
  pv="docker compose -p ums-preview --env-file .env.preview -f deploy/preview.compose.yml"
  mkdir "$work/sign-in"; pv_secret="$(rnd)$(rnd)"
  for app in maths-ranger made-up; do
    printf '{ "client": "%s", "name": "%s", "origin": "https://%s-preview.release-test.invalid", "callback": "/auth/callback", "secret": "%s" }\n' "$app" "$app" "$app" "$pv_secret" >"$work/sign-in/$app.json"
  done
  export PREVIEW_SIGNIN_DIR="$work/sign-in" PREVIEW_KC_MEMORY=1400m PREVIEW_KC_HEAP_PERCENT=45
  export APP_DATABASES_DIR="$work/app-databases"
  PREVIEW_URL=https://ums-preview.release-test.invalid scripts/preview.sh >"$work/preview.log" 2>&1 || { tail -60 "$work/preview.log"; $pv logs --tail 60 keycloak ums; fail "scripts/preview.sh"; }
  deploy/preview/connect-apps.sh >>"$work/preview.log" 2>&1 || { tail -20 "$work/preview.log"; fail "connect-apps.sh, second run"; }
  # An app's database on the whole preview: UMS still works beside it, and a restart keeps it.
  printf 'owner=%s\napp=%s\njobs=%s\n' "$pv_secret" "$pv_secret" "$pv_secret" | deploy/preview/app-database.sh maths-ranger >>"$work/preview.log" 2>&1 \
    && deploy/preview/app-database.sh --again >>"$work/preview.log" 2>&1 || { tail -20 "$work/preview.log"; fail "app-database.sh on the preview"; }
  if grep -qF -- "$pv_secret" "$work/preview.log"; then fail "the preview's log shows an app's secret"; fi
  for app in maths-ranger made-up; do
    out="$($pv exec -T -e APP="$app" -e SECRET="$pv_secret" ums node --input-type=module - <<'JS'
const kc = "http://keycloak:8080/auth/realms/mrsalih/protocol/openid-connect", { APP, SECRET } = process.env;
const q = (secret) => new URLSearchParams({ grant_type: "client_credentials", client_id: APP, client_secret: secret });
const page = await fetch(`${kc}/auth?client_id=${APP}&response_type=code&scope=openid&code_challenge_method=S256&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&redirect_uri=${encodeURIComponent(`https://${APP}-preview.release-test.invalid/auth/callback`)}`);
const form = (await page.text()).includes("kc-form-login");
const wrong = (await fetch(`${kc}/token`, { method: "POST", body: q("wrong") })).status;
const t = await (await fetch(`${kc}/token`, { method: "POST", body: q(SECRET) })).json();
const feed = await fetch("http://localhost:4000/v1/apps/changes?after=0", { headers: { authorization: `Bearer ${t.access_token}` } });
console.log(form, wrong, feed.status);
JS
)"
    [[ "$out" == "true 401 200" ]] || fail "$app on the preview: sign-in page, wrong secret, feed of deleted people = '$out', not 'true 401 200'"
  done
  [[ "$($pv exec -T postgres psql -U postgres -d ums -tAc "select count(*) from class_member where class_id = '3da7ae1c-0ad0-4817-867a-0e3877cdcdab'" | tr -d '[:space:]')" == 2 ]] || fail "the made-up school for Maths Ranger's preview is not there"
  [[ "$($pv exec -T postgres psql -U postgres -d ums -tAc "select string_agg(distinct usename, ',') || (select ':' || count(*) from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and relowner <> 'ums'::regrole) from pg_stat_activity where datname = 'ums' and usename <> 'postgres'" | tr -d '[:space:]')" == ums_app:0 ]] || fail "UMS on the preview doesn't run with its own login, or a table isn't owned by the other one"
  $pv down -v --remove-orphans >/dev/null 2>&1; rm -f .env.preview
  ok "the preview starts in a small server's memory; both apps sign in, and no secret is printed"
fi

echo
echo "OK: release test passed at commit $(git rev-parse --short HEAD 2>/dev/null || echo '?')"
