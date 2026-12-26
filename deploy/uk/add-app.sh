#!/usr/bin/env bash
# Connects apps that Add repo has put on this server to its sign-in: a Keycloak client and a place
# on UMS's approved list for each. Run it once per app, after Add repo; several at once is quicker:
#
#   sudo /opt/dino-ums/deploy/uk/add-app.sh maths-ranger reading-ranger
#
# Nothing is typed: the address, name and purpose come from the app's own deploy/dino-app.json
# ("installations.uk"), and its client secret from the .env that Add repo made in /opt/<app>. No
# secret is printed. Keycloak restarts once (about a minute: people can't sign in meanwhile).
# Safe to run again: it puts the Keycloak client right and leaves what UMS already has.
# After it, a school admin switches the app on for their school in UMS.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
STACK="${STACK:-/opt/dino-webhook/servers/prod-uk}"
APPS_DIR="${APPS_DIR:-/opt}"
read -r -a CURL <<<"${SITE_CURL:-curl}"

say()  { printf '\n\033[1m== %s\033[0m\n' "$*"; }
ok()   { printf '   ok: %s\n' "$*"; }
die()  { printf '\n\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "run with sudo."
(( $# )) || die "which app? For example: sudo $0 maths-ranger"

# Everything is read and checked before anything is touched.
say "Reading each app's settings"
UK_APPS=""; UK_APP_SECRETS=""; hosts=()
for app in "$@"; do
  [[ "$app" =~ ^[a-z][a-z0-9-]{1,39}$ ]] || die "\"$app\" is not an app name."
  dir="$APPS_DIR/$app"
  [[ -f "$dir/deploy/dino-app.json" ]] || die "$app is not on this server yet: run Add repo on the UK dashboard first."
  line="$(node - "$dir/deploy/dino-app.json" "$app" <<'JS'
const [file, app] = process.argv.slice(2);
const stop = (why) => { console.error(`${file}: ${why}`); process.exit(1); };
const m = JSON.parse(require("node:fs").readFileSync(file, "utf8"));
const uk = m.installations?.uk;
if (m.name !== app) stop(`is for ${m.name}, not ${app}`);
if (!uk?.ums) stop('has no "ums" under "installations.uk" (name, purpose, dataUsed), so it does not sign in through UMS');
const client = m.keycloak?.client ?? app;
if (!/^[a-z][a-z0-9-]{1,39}$/.test(client)) stop(`"${client}" is not a client id`);
if (!/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(uk.hostname ?? "")) stop(`"${uk.hostname}" is not a hostname`);
const text = ["name", "purpose", "dataUsed"].map((k) => {
  const v = uk.ums[k];
  if (typeof v !== "string" || !v.trim() || /[\u0000-\u001f]/.test(v)) stop(`installations.uk.ums.${k} must be one line of text`);
  return v.trim();
});
console.log([app, client, uk.hostname, ...text].join("\t"));
JS
)" || die "$app: its settings can't be used (above). Nothing was changed."
  secret="$(grep -E '^KEYCLOAK_CLIENT_SECRET=' "$dir/.env" 2>/dev/null | tail -n 1 | cut -d= -f2- || true)"
  [[ "$secret" =~ ^[A-Za-z0-9_-]{32,}$ ]] || die "$dir/.env has no KEYCLOAK_CLIENT_SECRET made by Add repo. Nothing was changed."
  UK_APPS+="${UK_APPS:+$'\n'}$line"; UK_APP_SECRETS+="${UK_APP_SECRETS:+ }$secret"
  hosts+=("$(cut -f3 <<<"$line")")
  ok "$app -> https://${hosts[-1]}"
done

! pgrep -f 'scripts/deploy\.sh|deploy-dashboard\.sh' >/dev/null || die "a deploy is running. Wait for it to finish, then run this again."

# shellcheck source=deploy/uk/lib-setup.sh
. "$here/lib-setup.sh"
dc() { (cd "$STACK" && docker compose "$@"); }    # as root: sudo would drop KC_SETUP_SECRET
kc_ready() {   # asks for the realm itself: the container can count as healthy a little too early
  local _
  for _ in $(seq 1 120); do
    dc exec -T ums node -e 'fetch("http://keycloak:8080/realms/mrsalih/.well-known/openid-configuration").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))' \
      </dev/null >/dev/null 2>&1 && { ok "Keycloak is up"; return 0; }
    sleep 5
  done
  die "Keycloak does not answer after 10 minutes: cd $STACK && sudo -u deploy docker compose logs keycloak | tail -n 50"
}

say "Keycloak (restarts once, about a minute)"
uk_apps_keycloak

say "UMS"
uk_apps_ums

# As a browser would: the app's Sign in address must end on Keycloak's sign-in page.
say "Checks"
jar="$(mktemp)"; trap 'rm -f "$jar"' EXIT
fails=0
for h in "${hosts[@]}"; do
  : > "$jar"
  if "${CURL[@]}" -fsSL --max-time 20 -c "$jar" -b "$jar" "https://$h/auth/login" 2>/dev/null | grep -q 'kc-form-login'; then ok "https://$h opens the sign-in page"
  else printf '   \033[33mwarning:\033[0m https://%s/auth/login does not reach the sign-in page\n' "$h"; fails=1; fi
done
(( fails == 0 )) || die "the apps are registered, but a sign-in page did not open. If an app was only just started, run this again in a minute."
echo
echo "Done. Next, switch each app on for a school in UMS (the school's Apps page)."
