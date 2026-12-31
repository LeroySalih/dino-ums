#!/usr/bin/env bash
# Lets the UMS preview send real emails to ONE address, to try them, and takes that away again (Leroy, Dec 30 2026).
# Run as deploy in the UMS preview's folder:
#   deploy/preview/real-email.sh          asks for the address and a Resend key, and sends a test email
#   deploy/preview/real-email.sh --test   sends another test email
#   deploy/preview/real-email.sh --off    takes the address and the key away
# They are kept in .env.preview here (git ignores it, and a preview reset keeps it) and never printed. The key: a new
# one, "Sending access" only, for one domain. Everything to any other address stays in the preview's mailbox (/mail).
# While the key is here, the branch on the preview could read it: take it away and delete it at Resend when done.
set -euo pipefail
cd "$(dirname "$0")/../.."
envf="${PREVIEW_ENV_FILE:-.env.preview}" project="${PREVIEW_PROJECT:-ums-preview}"
fail() { echo "FAILED  $*" >&2; exit 1; }
[[ -f "$envf" ]] || fail "no $envf here: this is not the UMS preview's folder, or it was never set up"
[[ -r "$envf" && -w "$envf" && -O "$envf" ]] || fail "run this as the user deploy: sudo -H -u deploy $0"
compose() { docker compose -p "$project" --env-file "$envf" -f deploy/preview.compose.yml "$@"; }
# Only UMS restarts. --no-deps leaves Keycloak and the database as they are.
restart() { compose up -d --no-deps --no-build --wait --wait-timeout 180 ums >/dev/null 2>&1 || fail "UMS did not come back up. Press Redeploy now on the dashboard"; }
save() { # the new lines, on standard input
  local new; new="$(mktemp "$envf.XXXXXX")"   # mktemp: only this user can read it
  { grep -v '^PREVIEW_REAL_EMAIL_' "$envf" || true; cat; } >"$new" && mv "$new" "$envf"
}
try() {
  compose exec -T ums node --input-type=module -e '
    const { sendRealCopy } = await import("/app/src/mailer.js");
    try {
      await sendRealCopy({ to: process.env.UMS_PREVIEW_REAL_TO, subject: "Test from the UMS preview", text: "Real emails from the UMS preview reach this address." });
      console.log("OK  test email sent. Look in your inbox, and in junk");
    } catch (e) { console.log(`FAILED  the test email was not sent (${e.responseCode ?? e.code ?? "error"}). 535: wrong key. 550 or 450: the domain is not the one the key is for`); process.exit(1); }' </dev/null
}

case "${1:-}" in
  --off)
    save </dev/null; restart
    echo "OK  the address and the key are gone from the preview. Now delete the key at resend.com > API Keys" ;;
  --test)
    grep -q '^PREVIEW_REAL_EMAIL_KEY=.' "$envf" || fail "no key here yet: run this without --test first"
    try ;;
  "")
    read -rp "Your email address: " to
    read -rp "Domain the key is for [mr-salih.uk]: " domain
    read -rsp "Resend key (hidden as you paste): " key; echo
    to="$(printf %s "$to" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')" key="$(printf %s "$key" | tr -d '[:space:]')" domain="${domain:-mr-salih.uk}"
    [[ "$to" =~ ^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]+$ ]] || fail "that is not one email address. Nothing was changed"
    [[ "$domain" =~ ^[a-z0-9.-]+\.[a-z]+$ ]] || fail "that is not a domain. Nothing was changed"
    [[ "$key" =~ ^re_[A-Za-z0-9_-]{8,}$ ]] || fail "a Resend key starts with re_. Nothing was changed"
    printf 'PREVIEW_REAL_EMAIL_TO=%s\nPREVIEW_REAL_EMAIL_FROM=no-reply@%s\nPREVIEW_REAL_EMAIL_KEY=%s\n' "$to" "$domain" "$key" | save
    restart; try ;;
  *) fail "usage: deploy/preview/real-email.sh, with --test or --off" ;;
esac
