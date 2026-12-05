#!/usr/bin/env bash
# Lets an app send people to UMS sign-up and get them back.
#   scripts/app-signup.sh <app code> <return URL prefix> [open|approval]
# e.g. scripts/app-signup.sh material-shop https://materials.mr-salih.org/
#
# - The return URL prefix is where UMS may send people after sign-up (return_to
#   must start with it). The first one is also the default.
# - open (default): anyone signed in may use the app; approval: new users wait.
# The app's Keycloak client must be its keycloak_client_id in the app table
# (set at /admin/apps), or be in UMS_APPS in .env (client=appcode).
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $# -ge 2 ]] || { sed -n 2,10p "$0"; exit 2; }
app="$1"; url="$2"; policy="${3:-open}"
[[ "$url" =~ ^https://[^/]+/ ]] || { echo "The URL must start with https:// and end the host with / (e.g. https://materials.mr-salih.org/)" >&2; exit 2; }
[[ "$policy" == open || "$policy" == approval ]] || { echo "Policy must be open or approval" >&2; exit 2; }
docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d ums \
  -v app="$app" -v url="$url" -v policy="$policy" <<'SQL'
update app set access_policy = :'policy',
       return_urls = case when :'url' = any(return_urls) then return_urls else array_append(return_urls, :'url') end
 where code = :'app'
returning code, name, access_policy, return_urls;
SQL
