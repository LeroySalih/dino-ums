#!/usr/bin/env bash
# Makes .env from .env.example with fresh random secrets. Refuses to overwrite.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ -e .env ]] && { echo ".env already exists; not overwriting."; exit 1; }
rand() { openssl rand -base64 48 | tr -d '/+=\n' | cut -c1-40; }
cp .env.example .env
for key in POSTGRES_PASSWORD KEYCLOAK_DB_PASSWORD UMS_DB_PASSWORD KC_BOOTSTRAP_ADMIN_PASSWORD UMS_BACKEND_CLIENT_SECRET DINO_CLIENT_SECRET CLAUDE_MCP_CLIENT_SECRET UMS_SIGNUP_CLIENT_SECRET UMS_BOOTSTRAP_ADMIN_PASSWORD; do
  sed -i "s|^${key}=.*|${key}=$(rand)|" .env
done
chmod 600 .env
echo "Wrote .env with new secrets. Now edit the domains and email at the top, and UMS_BOOTSTRAP_ADMIN_EMAIL (your site admin login)."
