#!/usr/bin/env bash
# Lets the other previews on this server sign in through the UMS preview, with its made-up people.
# The dashboard's Add repo runs it after leaving an app's file (client id, address, secret) in
# /srv/preview/sign-in, and scripts/preview.sh runs it on every start, so a reset puts them all back.
# Does nothing where there are no such files (coding). Prints no secret. Safe to run again.
set -euo pipefail
cd "$(dirname "$0")/../.."
dir="${PREVIEW_SIGNIN_DIR:-/srv/preview/sign-in}"
shopt -s nullglob
files=("$dir"/*.json)
(( ${#files[@]} )) || { echo "OK  no other previews sign in here"; exit 0; }
[[ -f .env.preview ]] || { echo "FAILED  the UMS preview is not set up yet: run scripts/preview.sh first" >&2; exit 1; }
password="$(sed -n 's/^PREVIEW_KC_ADMIN_PASSWORD=//p' .env.preview)"
{ printf '%s\n' "$password"; for f in "${files[@]}"; do cat "$f"; echo; done; } |
  docker compose -p ums-preview --env-file .env.preview -f deploy/preview.compose.yml run --rm -T --no-deps ums-migrate node scripts/preview-apps.js   # it adds a trigger, which UMS's own login may not
