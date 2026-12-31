#!/usr/bin/env bash
# The UMS preview on the coding server (ums-preview.mr-salih.org): run by its dashboard agent (app
# ums-preview) after it has checked out the pushed claude/* branch in this folder.
#   scripts/preview.sh           rebuild and restart (the preview's data is kept)
#   scripts/preview.sh --reset   also wipe the preview's databases (this project's own volumes only)
#                                and fill them again with the made-up data. Other apps' databases on
#                                it (deploy/preview/app-database.sh) come back empty
# Its own compose project (deploy/preview.compose.yml, project ums-preview), so it never touches
# live UMS, live Keycloak or their data. Made-up data only: the testbed's fake DINO school
# (import:dino --activate-guardians) and seed:extra, with the testbed's test logins (testbed/README.md),
# plus the preview's own logins (testbed/ums/scripts/preview-logins.js, below).
# Secrets are random and preview-only, kept in .env.preview here (never committed).
# Exits non-zero if the preview does not come up.
set -euo pipefail
cd "$(dirname "$0")/.."

envf=.env.preview
if [[ ! -f "$envf" ]]; then
  echo "== Making $envf (random preview-only secrets)"
  rnd() { LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 40 || true; }
  ( umask 077
    cat >"$envf" <<EOF
PREVIEW_URL=${PREVIEW_URL:-https://ums-preview.mr-salih.org}
PREVIEW_DB_PASSWORD=$(rnd)
PREVIEW_KC_ADMIN_PASSWORD=$(rnd)
PREVIEW_UMS_BACKEND_SECRET=$(rnd)
PREVIEW_DINO_SECRET=$(rnd)
PREVIEW_MCP_SECRET=$(rnd)
PREVIEW_SIGNUP_SECRET=$(rnd)
EOF
  )
fi
# Added after the first previews: a preview-only key for encrypted pupil fields.
if ! grep -q '^PREVIEW_FIELD_KEYS=' "$envf"; then
  ( umask 077; echo "PREVIEW_FIELD_KEYS=p1:$(head -c 32 /dev/urandom | base64 | tr -d '\n')" >>"$envf" )
fi
# Added in December 2026: the login that owns UMS's tables, as on live (deploy/postgres/ums-logins.sh).
if ! grep -q '^PREVIEW_UMS_DB_PASSWORD=' "$envf"; then
  ( umask 077; echo "PREVIEW_UMS_DB_PASSWORD=$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 40 || true)" >>"$envf" )
fi
set -a; . "./$envf"; set +a
case "$PREVIEW_URL" in
  https://ums.mr-salih.org*|https://auth.mr-salih.org*) echo "ERROR: PREVIEW_URL in $envf is the live address" >&2; exit 1 ;;
esac

# A small server (prev-uk, 4 GB): Keycloak gets a limit, so it can't crowd out the other previews.
if (( $(awk '/^MemTotal/{print $2}' /proc/meminfo) < 6 * 1024 * 1024 )); then
  export PREVIEW_KC_MEMORY="${PREVIEW_KC_MEMORY:-1400m}" PREVIEW_KC_HEAP_PERCENT="${PREVIEW_KC_HEAP_PERCENT:-45}"
fi

compose() { docker compose -p ums-preview --env-file "$envf" -f deploy/preview.compose.yml "$@"; }

docker network inspect dino-app >/dev/null 2>&1 || docker network create dino-app >/dev/null
# Between Postgres and the servers of apps with their own database on it; --internal: no way out.
docker network inspect apps-db >/dev/null 2>&1 || docker network create --internal apps-db >/dev/null
compose build
if [[ "${1:-}" == "--reset" ]]; then
  echo "== Reset: wiping the preview's databases"
  compose down -v --remove-orphans   # ums-preview_* volumes only
fi
echo "== Starting (Keycloak takes a few minutes on its first start)"
compose up -d --remove-orphans --wait --wait-timeout 600
# The apps' own databases and logins (after a reset: empty ones, with the same passwords as before).
bash deploy/preview/app-database.sh --again

# Every way in (Guest, Pupil, Pupil + Parent, Teacher, School, Teacher without a school) starts off everywhere; the preview starts
# with them all on, to try them. Only until someone saves Site admin > Sign In Flows here: that choice is kept.
# (The apps' own ticks: src/previewlogins.js and src/previewapps.js.)
if [[ "$(compose exec -T postgres psql -U postgres -d ums -qtAc "insert into installation_settings (self_signup, self_signup_min_age, parent_home_accounts, school_pick_list, guest, teacher, school, teacher_no_school)
    values (true, 13, true, true, true, true, true, true) on conflict do nothing returning 1" | tr -d '[:space:]')" == 1 ]]; then
  compose restart ums    # UMS reads the saved settings as it starts
  compose up -d --wait --wait-timeout 300
  echo "OK  every way in is on for the preview"
fi

# Keycloak sends its emails (sign-up checks, password resets) to Mailpit. Safe to run again.
kcadm() { compose exec -T keycloak /opt/keycloak/bin/kcadm.sh "$@" --config /tmp/kcadm.config; }
kcadm config credentials --server http://localhost:8080/auth --realm master --user admin --password "$PREVIEW_KC_ADMIN_PASSWORD" >/dev/null
kcadm update realms/mrsalih -s resetPasswordAllowed=true -s smtpServer.host=mailpit -s smtpServer.port=1025 \
  -s smtpServer.from=no-reply@mr-salih.test -s 'smtpServer.fromDisplayName=mr-salih.org (preview)'
echo "OK  Keycloak emails go to Mailpit"
# The dino client signs in DINO-lite at /dino (an existing realm was imported with another address).
dino_client="$(kcadm get clients -r mrsalih -q clientId=dino --fields id --format csv --noquotes | tail -1)"
kcadm update "clients/$dino_client" -r mrsalih -s "redirectUris=[\"$PREVIEW_URL/dino/*\"]" -s "webOrigins=[\"$PREVIEW_URL\"]" \
  -s "attributes.\"post.logout.redirect.uris\"=$PREVIEW_URL/dino/*"
echo "OK  DINO-lite signs in at $PREVIEW_URL/dino"
# Export links ask for a password and an authenticator app code (GDPR day 4): the ums-export
# client and its sign-in flow, added to a preview realm made before them. Safe to run again.
KC_EXEC="docker compose -p ums-preview --env-file $PWD/$envf -f $PWD/deploy/preview.compose.yml exec -T keycloak" KC_SERVER=http://localhost:8080/auth \
  KC_ADMIN_USER=admin KC_ADMIN_PASSWORD="$PREVIEW_KC_ADMIN_PASSWORD" UMS_PUBLIC_URL="$PREVIEW_URL" deploy/scripts/set-export-mfa.sh >/dev/null
echo "OK  export links ask for an authenticator app code (client ums-export)"

# The made-up data, once, into an empty database.
accounts() { compose exec -T postgres psql -U postgres -d ums -tAc "select count(*) from account" | tr -d '[:space:]'; }
# The preview's own logins (Leroy, 17-12-2026 and 19-12-2026; testbed/ums/src/previewlogins.js): site
# admin leroy@mr-salih-test.org (the only one), and leroy@bisak-test.org, school admin of the
# made-up school BISAK. Password Ums-test-1. Both scripts are re-runnable, so they run on every start
# and an existing preview database picks up a change here without a reset.
site_admin=leroy@mr-salih-test.org
if [[ "$(accounts)" == 0 ]]; then
  echo "== Empty database: adding the made-up schools and logins"
  DINO_DATABASE_URL="postgres://postgres:$PREVIEW_DB_PASSWORD@postgres:5432/dino" \
    compose exec -T -e DINO_DATABASE_URL -e IMPORT_PLATFORM_ADMIN_EMAILS="$site_admin" ums npm run --silent import:dino -- --activate-guardians
fi
compose exec -T ums node scripts/preview-logins.js
compose exec -T ums npm run --silent seed:extra
# Other previews on this server that sign in through this one (prev-uk).
bash deploy/preview/connect-apps.sh
n="$(accounts)"
[[ "$n" -gt 0 ]] && echo "OK  made-up data ($n accounts)" || { echo "FAILED  no accounts in the preview database"; exit 1; }
admins="$(compose exec -T postgres psql -U postgres -d ums -tAc "select coalesce(string_agg(email, ','), '') from account where is_platform_admin" | tr -d '[:space:]')"
if [[ "$admins" == "$site_admin" ]]; then echo "OK  site admin login $site_admin (and leroy@bisak-test.org for BISAK)"
else echo "FAILED  the site admin login is '$admins', not $site_admin"; exit 1; fi

# Smoke test through the proxy, as the tunnel sees it (the preview has no host port).
get() { compose exec -T proxy wget -qO- "http://127.0.0.1:8080$1"; }
check() { if get "$1" | grep -q -- "$2"; then echo "OK  $1"; else echo "FAILED  $1 (wanted $2)"; exit 1; fi; }
check /health '"ok":true'
check /auth/realms/mrsalih/.well-known/openid-configuration "\"issuer\":\"$PREVIEW_URL/auth/realms/mrsalih\""
check /.well-known/oauth-protected-resource/mcp "$PREVIEW_URL/mcp"
check /mail/ 'Mailpit'
check /dino/ 'DINO-lite'

# Old preview images pile up with every push: drop the ones no container uses (never volumes).
docker image prune -f >/dev/null 2>&1 || true
[[ "${1:-}" != "--reset" ]] || bash deploy/preview/app-database.sh --after-reset
echo "OK: preview is up at commit $(git rev-parse --short HEAD) ($(get /health))"
