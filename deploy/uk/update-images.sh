#!/usr/bin/env bash
# Updates the ready-made images on prod-uk that a UMS deploy does not refresh: Caddy (HTTPS for
# every site) and ntfy (phone alerts). Cyber Essentials A6.5 wants important fixes in within 14 days.
#
#   sudo /opt/dino-ums/deploy/uk/update-images.sh check   list every container and its image's age
#   sudo /opt/dino-ums/deploy/uk/update-images.sh         update Caddy, then ntfy
#
# The versions are the ones in the deployed code (deploy/docker-compose.yml, deploy/ntfy/compose.yml),
# so a new version is a pull request first; between versions this fetches the newest build.
#
# Caddy: fetches the image, has it check the server's real settings, notes how every site answers,
# replaces the container (all sites stop for a few seconds), and checks that every site answers the
# same. If not, the old image goes back. ntfy: runs its own install.sh, which tests it and sends one
# message to the phone; if that fails, the old version goes back.
# Safe to run again: what is already up to date is left alone. No volume or database is touched,
# and it never runs `down` or `--remove-orphans` (UMS and the dashboard share one project).
set -euo pipefail
UMS_DIR="${UMS_DIR:-/opt/dino-ums}"
STACK="${STACK:-/opt/dino-webhook/servers/prod-uk}"
NTFY_DIR="${NTFY_DIR:-/opt/ntfy}"
RUN_AS="${RUN_AS:-deploy}"
HTTPS_PORT="${HTTPS_PORT:-443}"
TRIES="${TRIES:-30}"
read -r -a CURL <<<"${SITE_CURL:-curl}"
KEEP=caddy:before-update

say()  { printf '\n\033[1m== %s\033[0m\n' "$*"; }
ok()   { printf '   ok: %s\n' "$*"; }
note() { printf '   %s\n' "$*"; }
die()  { printf '\n\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "run with sudo."
[[ -z "${1:-}" || "$1" == check ]] || die "unknown option $1 (only: check)."

ages() {
  local name image id created days
  while read -r name; do
    read -r image id < <(docker inspect -f '{{.Config.Image}} {{.Image}}' "$name")
    created="$(docker image inspect -f '{{.Created}}' "$id" 2>/dev/null | cut -c1-10)" || created=""
    [[ -n "$created" ]] || { note "$name: $image, age unknown"; continue; }
    days=$(( ($(date +%s) - $(date -d "$created" +%s)) / 86400 ))
    note "$name: $image, built $created, $days days ago$( ((days > 14)) && echo '  <- over 14 days' || true)"
  done < <(docker ps --format '{{.Names}}' | sort)
}
if [[ "${1:-}" == check ]]; then say "Images on this server"; ages; exit 0; fi

! pgrep -f 'scripts/deploy\.sh|deploy-dashboard\.sh' >/dev/null || die "a deploy is running. Wait for it to finish, then run this again."
cd "$STACK"
compose() { sudo -u "$RUN_AS" docker compose "$@"; }

# ---------------------------------------------------------------------------
say "Caddy"
cid="$(compose ps -q caddy)"
[[ "$(wc -w <<<"$cid")" == 1 ]] || die "expected one running Caddy container, found $(wc -w <<<"$cid")."
image="$(compose config --images caddy | grep -m1 '^caddy:' || true)"
[[ -n "$image" ]] || die "no caddy image in the compose file in $STACK."
old="$(docker inspect -f '{{.Image}}' "$cid")"
was="$(docker exec "$cid" caddy version | cut -d' ' -f1)"
docker image tag "$old" "$KEEP"        # before the pull, which can take the name off the old image
compose pull -q caddy || die "could not fetch $image. Nothing has changed."
new="$(docker image inspect -f '{{.Id}}' "$image")"

sites() {
  docker exec "$cid" caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile 2>/dev/null \
    | grep -oE '"host":\[[^]]*\]' | grep -oE '"[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+"' | tr -d '"' | sort -u
}
answer() { "${CURL[@]}" -s -o /dev/null -w '%{http_code}' --max-time 10 --resolve "$1:$HTTPS_PORT:127.0.0.1" "https://$1:$HTTPS_PORT/" || true; }

if [[ "$old" == "$new" ]]; then
  ok "$was is already the newest build of $image"
else
  compose run --rm --no-deps -T caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 \
    || die "the new Caddy does not accept this server's settings. Nothing has changed."
  ok "the new Caddy accepts this server's settings"
  hosts="$(sites || true)"
  [[ -n "$hosts" ]] || die "could not read the list of sites from Caddy. Nothing has changed."
  declare -A before=()
  for h in $hosts; do
    before[$h]="$(answer "$h")"
    if [[ "${before[$h]}" =~ ^(000|5..)$ ]]; then note "$h is not working now (${before[$h]}), so it is not checked after"; unset "before[$h]"; fi
  done
  [[ ${#before[@]} -gt 0 ]] || die "no site answers now, so the update could not be checked. Nothing has changed."

  wrong=""
  all_same() {
    local h got _
    for _ in $(seq "$TRIES"); do
      wrong=""
      for h in "${!before[@]}"; do
        got="$(answer "$h")"
        [[ "$got" == "${before[$h]}" ]] || wrong+="$h (${before[$h]} before, $got now) "
      done
      [[ -z "$wrong" ]] && return 0
      sleep 2
    done
    return 1
  }
  if compose up -d --no-deps caddy && all_same; then
    cid="$(compose ps -q caddy)"
    ok "$was -> $(docker exec "$cid" caddy version | cut -d' ' -f1); all ${#before[@]} sites answer as before: $(tr '\n' ' ' <<<"$hosts")"
  else
    echo "   The new Caddy is not right: ${wrong:-it did not start}. Putting $was back."
    docker logs --tail 20 "$(compose ps -aq caddy)" 2>&1 | sed 's/^/   | /' || true
    docker image tag "$KEEP" "$image"
    compose up -d --no-deps caddy || die "$was did not start either. Look at: cd $STACK && sudo -u $RUN_AS docker compose logs --tail 50 caddy"
    all_same && die "Caddy is back on $was and every site answers. ntfy was not touched."
    die "Caddy is back on $was, but these sites still answer differently: $wrong"
  fi
fi

# ---------------------------------------------------------------------------
say "ntfy"
if [[ ! -f "$NTFY_DIR/compose.yml" ]]; then
  note "not installed in $NTFY_DIR, so nothing to do"
else
  want="$(awk '$1 == "image:" { print $2; exit }' "$UMS_DIR/deploy/ntfy/compose.yml")"
  have="$(docker inspect -f '{{.Config.Image}}' ntfy 2>/dev/null || true)"
  if [[ "$want" == "$have" ]] && cmp -s "$UMS_DIR/deploy/ntfy/compose.yml" "$NTFY_DIR/compose.yml"; then
    ok "$have is already the version in the deployed code"
  else
    docker pull -q "$want" >/dev/null || die "could not fetch $want. ntfy has not changed."
    saved="$(mktemp -d)"
    cp -p "$NTFY_DIR/compose.yml" "$NTFY_DIR/install.sh" "$saved/"
    for f in compose.yml install.sh test.sh README.md; do cp "$UMS_DIR/deploy/ntfy/$f" "$NTFY_DIR/$f"; done
    if "$NTFY_DIR/install.sh" > "$saved/log" 2>&1; then
      ok "${have:-not running} -> $want; its own checks passed and a test message went to the phone"
    else
      tail -n 15 "$saved/log" | sed 's/^/   | /'
      cp -p "$saved/compose.yml" "$saved/install.sh" "$NTFY_DIR/"
      docker compose -f "$NTFY_DIR/compose.yml" up -d --wait --wait-timeout 90 || die "the update failed and the old ntfy did not start. Look at: sudo docker logs --tail 50 ntfy"
      die "the ntfy update failed (above); ${have:-the old version} is back."
    fi
    rm -rf "$saved"
  fi
fi

say "Images on this server now"
ages
echo
echo "Done. An image over 14 days old is fine when it is the newest its makers have published."
