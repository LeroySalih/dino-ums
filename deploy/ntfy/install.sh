#!/usr/bin/env bash
# Sets up our own ntfy server on this machine (GDPR design rule 26; guide: README.md):
#
#   sudo /opt/ntfy/install.sh         install, or apply a change; safe to run again
#   sudo /opt/ntfy/install.sh test    send a test message to the phone
#
# It makes the phone's password and UMS's access tokens (kept in /etc/dino-server/ntfy.env, root
# only, never printed), starts the container, adds https://ntfy.<DOMAIN> to the server's Caddy,
# puts UMS's settings in its .env, then checks that nobody gets in without a password or token.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
CONF="${CONF:-/etc/dino-server}"
SITES="${SITES:-/etc/dino-caddy/apps}"
UMS_ENV="${UMS_ENV:-/opt/dino-ums/deploy/.env}"
SECRETS="$CONF/ntfy.env"
STACK="${STACK:-/opt/dino-webhook/servers/prod-uk}"
NET="${NET:-dino-app}"
read -r -a CURL <<<"${NTFY_CURL:-curl}"           # test.sh points this at its own Caddy

say()  { printf '\n\033[1m== %s\033[0m\n' "$*"; }
ok()   { printf '   ok: %s\n' "$*"; }
die()  { printf '\n\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "run with sudo."
if [[ -z "${DOMAIN:-}" ]]; then
  [[ -f "$CONF/settings.env" ]] || die "no $CONF/settings.env. Give the domain yourself: sudo DOMAIN=mr-salih.uk $0"
  DOMAIN="$(. "$CONF/settings.env" && printf '%s' "${DOMAIN:-}")"
fi
[[ -n "$DOMAIN" ]] || die "DOMAIN is not set in $CONF/settings.env."
host="ntfy.$DOMAIN"

rand() { openssl rand -base64 96 | tr -d '/+=\n' | cut -c1-"$1"; }
getkey() { grep -E "^$2=" "$1" 2>/dev/null | tail -n 1 | cut -d= -f2- || true; }
# Sets KEY=value in a file without printing it; keeps its owner, mode and every other line.
setkey() {
  local file="$1" key="$2" val="$3" tmp
  tmp="$(mktemp)"
  awk -v k="$key" -v line="$key=$val" 'BEGIN{d=0} index($0, k"=")==1 { if (!d) print line; d=1; next } { print } END{ if (!d) print line }' "$file" > "$tmp"
  cat "$tmp" > "$file"; rm -f "$tmp"
}
# curl with the login or token on stdin, so it is never in the process list. Prints the HTTP status.
status() { # credential-config-line url [curl options]
  local cred="$1" url="$2"; shift 2
  printf '%s\n' "$cred" | "${CURL[@]}" -sS -o /dev/null -w '%{http_code}' --max-time 15 -K - "$@" "$url" || true
}
bearer() { printf 'header = "Authorization: Bearer %s"' "$(getkey "$SECRETS" "$1")"; }
phone() { printf 'user = "%s:%s"' "$(getkey "$SECRETS" PHONE_USER)" "$(getkey "$SECRETS" PHONE_PASSWORD)"; }

send_test() {
  local s
  s="$(status "$(bearer UMS_LIVE_TOKEN)" "https://$host/ums-live" -H "Title: ntfy is working" -H "Tags: white_check_mark" -d "A test from $host. Nothing is wrong.")"
  [[ "$s" == 200 ]] || die "the test message was not accepted (HTTP $s)."
  ok "test message sent to the topic ums-live"
}
if [[ "${1:-}" == test ]]; then
  [[ -f "$SECRETS" ]] || die "not installed yet: run $0 first."
  send_test; exit 0
fi
[[ -z "${1:-}" ]] || die "unknown option $1."

# ---------------------------------------------------------------------------
say "This server"
# Both come with the dashboard's code from 22 Dec 2026; with older code, restarting Caddy changes nothing.
caddy_fix() {
  if grep -q dino-caddy "$STACK/ums.override.yml" 2>/dev/null; then echo "Run: cd $STACK && sudo -u deploy docker compose up -d --no-deps caddy"
  else echo "The dashboard's code on this server is too old for it. Run: cd /opt/dino-webhook && sudo -u deploy servers/prod-uk/deploy-dashboard.sh
Then: cd $STACK && sudo -u deploy docker compose up -d --no-deps caddy"; fi
}
docker network inspect "$NET" >/dev/null 2>&1 || die "there is no $NET network. $(caddy_fix)"
caddy="${CADDY_ID:-$(docker ps -q --filter label=com.docker.compose.service=caddy)}"
[[ "$(wc -w <<<"$caddy")" == 1 ]] || die "expected one running Caddy container here, found $(wc -w <<<"$caddy")."
docker inspect -f '{{range .Mounts}}{{println .Source}}{{end}}' "$caddy" | grep -qxF "$SITES" \
  || die "Caddy does not read $SITES yet. $(caddy_fix)"
ok "Caddy and the dino-app network are here"
if [[ -z "${SKIP_DNS:-}" ]]; then
  ip4="$(curl -fsS4 --max-time 5 https://ifconfig.me 2>/dev/null || true)"
  got="$(getent ahostsv4 "$host" | awk 'NR==1{print $1}' || true)"
  [[ -n "$got" ]] || die "$host has no address yet. In Cloudflare add an A record: name ntfy, IPv4 ${ip4:-this server}, DNS only (grey cloud). Wait a few minutes, run this again."
  [[ -z "$ip4" || "$got" == "$ip4" ]] || die "$host points at $got, not this server ($ip4). Fix the A record (DNS only, grey cloud), wait a few minutes, run this again."
  ok "$host -> $got"
fi

# ---------------------------------------------------------------------------
say "Password and tokens ($SECRETS)"
umask 077
install -d -m 700 "$CONF"
[[ -f "$SECRETS" ]] || printf '# Made by /opt/ntfy/install.sh. Root only. Never paste this file or its values anywhere.\n' > "$SECRETS"
chmod 600 "$SECRETS"
image="$(awk '$1 == "image:" { print $2; exit }' "$here/compose.yml")"
hash_of() { printf '%s\n%s\n' "$1" "$1" | docker run --rm -i --network none "$image" user hash 2>/dev/null | grep -oE '\$2[aby]\$[0-9]+\$[./A-Za-z0-9]{53}'; }
have() { [[ -n "$(getkey "$SECRETS" "$1")" ]]; }
have PHONE_USER || setkey "$SECRETS" PHONE_USER leroy
have PHONE_PASSWORD || { setkey "$SECRETS" PHONE_PASSWORD "$(rand 24)"; setkey "$SECRETS" PHONE_HASH ""; }
have PHONE_HASH || setkey "$SECRETS" PHONE_HASH "$(hash_of "$(getkey "$SECRETS" PHONE_PASSWORD)")"
# ntfy wants a password for the senders too; they only ever use tokens, so it is thrown away.
have SENDER_HASH || setkey "$SECRETS" SENDER_HASH "$(hash_of "$(rand 40)")"
# A token is tk_ and 29 lower-case letters or digits.
token() { local t; t="$(openssl rand -hex 32)"; printf 'tk_%s' "${t:0:29}"; }
for k in UMS_LIVE_TOKEN UMS_PREVIEW_TOKEN; do have "$k" || setkey "$SECRETS" "$k" "$(token)"; done
have PHONE_HASH && have SENDER_HASH || die "could not make the password hashes (docker run $image user hash)."
sec() { getkey "$SECRETS" "$1"; }
ok "made, or already there"

# ---------------------------------------------------------------------------
say "ntfy ($here)"
cat > "$here/server.yml.tmp" <<EOF
# Written by install.sh from $SECRETS. Change that or install.sh, not this file.
base-url: "https://$host"
listen-http: ":8080"
behind-proxy: true
cache-file: "/var/lib/ntfy/cache.db"
cache-duration: "12h"
auth-file: "/var/lib/ntfy/auth.db"
auth-default-access: "deny-all"
enable-signup: false
enable-login: false
web-root: "disable"
# Instant alerts on an iPhone: the public relay is told a message id, never the text (DASH-4).
upstream-base-url: "https://ntfy.sh"
# The phone only reads; each UMS only writes, to its own topic.
auth-users:
  - "$(sec PHONE_USER):$(sec PHONE_HASH):user"
  - "ums-live:$(sec SENDER_HASH):user"
  - "ums-preview:$(sec SENDER_HASH):user"
auth-access:
  - "$(sec PHONE_USER):ums-live:read-only"
  - "$(sec PHONE_USER):ums-preview:read-only"
  - "ums-live:ums-live:write-only"
  - "ums-preview:ums-preview:write-only"
auth-tokens:
  - "ums-live:$(sec UMS_LIVE_TOKEN):UMS live"
  - "ums-preview:$(sec UMS_PREVIEW_TOKEN):UMS preview"
EOF
changed=""
cmp -s "$here/server.yml.tmp" "$here/server.yml" || changed=yes
cat "$here/server.yml.tmp" > "$here/server.yml"; rm -f "$here/server.yml.tmp"
chown root:10001 "$here/server.yml"; chmod 640 "$here/server.yml"
install -d -o 10001 -g 10001 -m 700 "$here/data"
docker compose -f "$here/compose.yml" up -d ${changed:+--force-recreate} --wait --wait-timeout 90 \
  || { docker logs --tail 30 ntfy || true; die "ntfy did not start."; }
ok "the container is healthy"

# ---------------------------------------------------------------------------
say "Address: https://$host"
site="$SITES/ntfy.caddy"
before="$(cat "$site" 2>/dev/null || true)"
cat > "$site.tmp" <<EOF
# Written by /opt/ntfy/install.sh.
$host {
	header Strict-Transport-Security "max-age=31536000"
	header -Server
	reverse_proxy ntfy:8080
}
EOF
chmod 644 "$site.tmp"; mv "$site.tmp" "$site"
for step in validate reload; do
  if ! msg="$(docker exec "$caddy" caddy "$step" --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1)"; then
    if [[ -n "$before" ]]; then printf '%s\n' "$before" > "$site"; else rm -f "$site"; fi
    die "Caddy refused the new address ($step), so its settings are as they were:
$(tail -n 5 <<<"$msg")"
  fi
done
for _ in $(seq 30); do "${CURL[@]}" -fsS -o /dev/null --max-time 10 "https://$host/v1/health" 2>/dev/null && up=yes && break; sleep 3; done
[[ "${up:-}" == yes ]] || die "https://$host does not answer after 90 seconds (the first certificate can be slow). Run this again; if it still fails: docker logs --tail 50 $caddy"
ok "answers over https"

# ---------------------------------------------------------------------------
say "Checks: only the right password and tokens work"
check() { [[ "$2" == "$3" ]] && ok "$1" || die "$1: got HTTP $2, wanted $3."; }
check "nobody can send without a token"        "$(status '' "https://$host/ums-live" -d x)" 403
check "nobody can read without a password"     "$(status '' "https://$host/ums-live/json?poll=1")" 403
check "UMS's token cannot read"                "$(status "$(bearer UMS_LIVE_TOKEN)" "https://$host/ums-live/json?poll=1")" 403
check "UMS's token works only on its own topic" "$(status "$(bearer UMS_LIVE_TOKEN)" "https://$host/ums-preview" -d x)" 403
check "the phone can read"                     "$(status "$(phone)" "https://$host/ums-live/json?poll=1")" 200
check "the phone cannot send"                  "$(status "$(phone)" "https://$host/ums-live" -d x)" 403

# ---------------------------------------------------------------------------
say "UMS's settings ($UMS_ENV)"
if [[ -f "$UMS_ENV" ]]; then
  setkey "$UMS_ENV" UMS_NTFY_URL "https://$host"
  setkey "$UMS_ENV" UMS_NTFY_TOPIC ums-live
  setkey "$UMS_ENV" UMS_NTFY_TOKEN "$(sec UMS_LIVE_TOKEN)"
  ok "address, topic and token are in place. UMS uses them from its next deploy."
else
  echo "   UMS is not on this server: put UMS_NTFY_URL, UMS_NTFY_TOPIC and UMS_NTFY_TOKEN in its .env yourself."
fi
send_test

cat <<EOF

ntfy is running. On the phone, in the ntfy app:
  1. Settings > Users > Add: server https://$host, user $(sec PHONE_USER), and the PHONE_PASSWORD from
       sudo less $SECRETS      (your own terminal only; never paste it into a chat)
  2. Settings > Default server: https://$host
  3. Subscribe to the topic ums-live. The test message is already waiting there.
Then send one that should arrive as a notification:  sudo $here/install.sh test
EOF
