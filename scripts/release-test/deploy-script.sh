#!/usr/bin/env bash
# Tests scripts/deploy.sh, for scripts/release-test.sh: a UMS that starts slowly, one that never starts, going back,
# and the release after that. Real git on a made-up repository; stand-ins for docker, curl, sleep and sudo.
set -euo pipefail
cd "$(dirname "$0")/../.."
t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
fail() { echo "FAIL: $*" >&2; [[ ! -f "$t/out" ]] || cat "$t/out" >&2; exit 1; }
export T="$t" GIT_CONFIG_GLOBAL="$t/gitconfig" GIT_CONFIG_NOSYSTEM=1
git config --global user.name test; git config --global user.email test@example.invalid
git config --global init.defaultBranch main; git config --global advice.detachedHead false

mkdir "$t/bin"
# "up -d" of everything fails as often as $T/failures says; Caddy by itself always starts.
cat > "$t/bin/docker" <<'EOS'
#!/usr/bin/env bash
echo "docker $*" >> "$T/calls"
if [[ "$*" == "compose up -d"* && "$*" != *--no-deps* ]]; then
  n="$(cat "$T/failures")"; if (( n > 0 )); then echo $((n - 1)) > "$T/failures"; echo "dependency failed to start: container ums-ums-1 is unhealthy" >&2; exit 1; fi
fi
EOS
printf '#!/bin/sh\n[ ! -f "$T/no-answer" ] || exit 22\necho '"'"'{"ok":true,"schema":"001"}'"'"'\n' > "$t/bin/curl"
printf '#!/bin/sh\necho "sleep $*" >> "$T/calls"\n' > "$t/bin/sleep"
printf '#!/bin/sh\n[ "$1" = -u ] && shift 2; exec "$@"\n' > "$t/bin/sudo"
chmod +x "$t"/bin/*; export PATH="$t/bin:$PATH"

git init -q "$t/repo"; mkdir -p "$t/repo/scripts" "$t/repo/deploy/scripts"
cp scripts/deploy.sh "$t/repo/scripts/"; printf 'echo backup >> "$T/calls"\n' > "$t/repo/deploy/scripts/backup-now.sh"; chmod +x "$t/repo/deploy/scripts/backup-now.sh"
echo .env > "$t/repo/.gitignore"
release() { echo "$1" > "$t/repo/version"; git -C "$t/repo" add -A; git -C "$t/repo" commit -qm "version $1"; }
release 1; git clone -q "$t/repo" "$t/live"; echo UMS_DOMAIN=ums.example.invalid > "$t/live/deploy/.env"
deploy() { # failures of "up -d", settings...
  echo "$1" > "$t/failures"; : > "$t/calls"; shift; rc=0; env "$@" bash "$t/live/scripts/deploy.sh" >"$t/out" 2>&1 </dev/null || rc=$?; }
calls() { grep -cx "$1" "$t/calls" || true; }
at() { git -C "$t/live" rev-parse --short HEAD; }
version() { cat "$t/live/version"; }

release 2; deploy 0 A=
[[ $rc == 0 && "$(version)" == 2 && "$(calls 'docker compose up -d')" == 1 && "$(calls '.*--no-deps.*')" == 0 && "$(calls 'sleep.*')" == 0 ]] || fail "a deploy without trouble"
echo "   without trouble: one start"

release 3; deploy 2 A=
[[ $rc == 0 && "$(calls 'docker compose up -d')" == 3 && "$(calls backup)" == 1 ]] || fail "a slow start is not tried again"
[[ "$(grep -A1 -x 'docker compose up -d' "$t/calls" | sed -n 2p)" == "docker compose up -d --no-deps caddy" ]] || fail "Caddy is not started at once after a failed start"
! grep -q "What to do now" "$t/out" || fail "help is printed after a deploy that worked"
echo "   a slow start: tried again, with Caddy open meanwhile"

before="$(at)"; release 4; deploy 99 A=
[[ $rc == 1 && "$(calls 'docker compose up -d')" == 6 && "$(calls 'docker builder prune.*')" == 0 ]] || fail "a start that keeps failing is not given up after 6 tries"
grep -q "git checkout $before && " "$t/out" || fail "the version to go back to is not the one before"
# Every command it prints runs as the owner of the server's copy, as printed.
me="sudo -u $(id -un)"
if grep -oE '(cd /[^ ]* && .*)$' "$t/out" | sed 's/^cd [^ ]* && //; s/ && /\n/g' | grep -v "^$me "; then fail "a command is printed without $me"; fi
deploy 99 START_TIMEOUT=0
[[ $rc == 1 && "$(calls 'docker compose up -d')" == 1 ]] || fail "it doesn't stop when its time is up"
grep -q "git checkout $before && " "$t/out" || fail "released again after a failure, it doesn't name the version before"
echo "   a start that keeps failing: given up, with the commands"

back="$(sed -n 's/^   a\. //p' "$t/out")" to_main="$(sed -n 's/.*or that release stops:  //p' "$t/out")"
echo 0 > "$t/failures"; bash -euc "$back" >/dev/null 2>&1; [[ "$(version)" == 3 ]] || fail "the printed command doesn't go back"
release 5; deploy 0 A=
[[ $rc == 1 && "$(version)" == 3 && "$(calls '.*')" == 0 ]] || fail "a release on a server that was taken back does something"
grep -qF "$to_main" "$t/out" || fail "it doesn't say how to return to main"
bash -euc "$to_main" >/dev/null 2>&1; deploy 0 A=; [[ $rc == 0 && "$(version)" == 5 ]] || fail "after returning to main the next release doesn't work"
echo "   going back and the release after it, with the printed commands"

release 6; touch "$t/no-answer"; deploy 0 HEALTH_TIMEOUT=0; rm "$t/no-answer"
[[ $rc == 1 ]] && grep -q "does not answer at https://ums.example.invalid/health" "$t/out" && grep -q "What to do now" "$t/out" || fail "no help when UMS doesn't answer"
echo "   UMS started but doesn't answer: the same commands"
