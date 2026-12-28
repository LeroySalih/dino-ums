#!/usr/bin/env bash
# Tests limit-logs.sh and trim-logs.py, as scripts/release-test.sh does: a real container's log is
# made old and trimmed while the container writes to it, and made-up system logs beside it. Its own
# folders stand in for /var/log and systemd's, so this machine's logs and timers are not touched.
# Needs root (or sudo without a password), Docker and Python.
set -euo pipefail
cd "$(dirname "$0")"
[[ $EUID -eq 0 ]] || exec sudo -n --preserve-env=NODE_IMAGE "$PWD/limit-logs-test.sh"
IMAGE="${NODE_IMAGE:-node:22-alpine}"
name=dino-trim-logs-test
t="$(mktemp -d)"
cleanup() { code=$?; docker rm -f "$name" >/dev/null 2>&1 || true; rm -rf "$t"; exit $code; }
trap cleanup EXIT
fail() { echo "FAILED  $*"; [[ ! -f "$t/out" ]] || sed 's/^/   /' "$t/out"; exit 1; }

mkdir -p "$t/bin" "$t/log" "$t/units" "$t/containers"
printf '#!/bin/sh\necho "$@" >> %s/journal-calls\ncase "$*" in *short-unix*) echo "$(date +%%s).0 host x: y";; esac\n' "$t" > "$t/bin/journalctl"
printf '#!/bin/sh\necho "$@" >> %s/systemctl-calls\n' "$t" > "$t/bin/systemctl"
chmod +x "$t/bin/"*
export PATH="$t/bin:$PATH" LOG_DIR="$t/log" CONTAINERS_DIR="$t/containers" UNITS="$t/units" TOOL="$t/dino-trim-logs"

# A container that counts, so a lost or broken line shows.
docker rm -f "$name" >/dev/null 2>&1 || true
docker run -d --name "$name" --log-driver json-file --log-opt max-size=20m --log-opt max-file=5 "$IMAGE" \
  sh -c 'i=0; while :; do i=$((i+1)); echo "n $i"; sleep 0.05; done' >/dev/null
id="$(docker inspect -f '{{.Id}}' "$name")"
real="$(docker inspect -f '{{.LogPath}}' "$name")"
ln -s "$(dirname "$real")" "$t/containers/$id"
sleep 2
hours_ago() { date -u -d "$1 hours ago" +%Y-%m-%dT%H:%M:%S; }
line() { printf '{"log":"%s from 192.0.2.1\\n","stream":"stderr","time":"%s.123456789Z"}\n' "$1" "$(hours_ago "$2")"; }
# Old lines in front, in place, as if the container had been quiet for weeks.
python3 - "$real" "$(line old-40 $((40*24)); line old-29 $((29*24+12)); line kept-28 $((28*24)))" <<'PY'
import sys
path, old = sys.argv[1:]
with open(path, "r+b") as f:
    now = f.read(); f.seek(0); f.write(old.encode() + b"\n" + now)
PY
{ line old-60 $((60*24)); line old-45 $((45*24)); } > "$real.2"       # full files Docker has set aside
{ line old-35 $((35*24)); line kept-20 $((20*24)); } > "$real.1"
echo '{"log":"cut off' >> "$real.1"
for n in "1 7" "2.gz 14" "3.gz 22" "4.gz 28"; do set -- $n; echo x > "$t/log/auth.log.$1"; touch -d "$2 days ago" "$t/log/auth.log.$1"; done
echo now > "$t/log/auth.log"
python3 - "$t/log/wtmp" <<'PY'
import struct, sys, time
with open(sys.argv[1], "wb") as f:
    for days in (90, 31, 10, 0):
        r = bytearray(384); struct.pack_into("<I", r, 340, int(time.time()) - days * 86400); r[44:44 + 2] = b"%02d" % days
        f.write(r)
PY

if ./limit-logs.sh check > "$t/out" 2>&1; then fail "check did not see the old lines"; fi
grep -qE "container $name .*too old" "$t/out" && grep -q 'wtmp .*too old' "$t/out" || fail "check does not name what is too old"
grep -q old-40 "$real" && [[ -f "$t/log/auth.log.4.gz" && ! -f "$TOOL" ]] || fail "check changed something"
if grep -qE 'rotate|vacuum' "$t/journal-calls"; then fail "check touched the journal"; fi
echo "OK  check shows which logs are too old and changes nothing"

inode="$(stat -c %i "$real")"
./limit-logs.sh > "$t/out" 2>&1 || fail "limit-logs.sh"
sleep 1
! grep -hq 'old-' "$real" "$real.1" "$real.2" || fail "old lines are still in the container's log"
grep -q kept-28 "$real" && grep -q kept-20 "$real.1" || fail "lines under 30 days were deleted"
[[ "$(stat -c %i "$real")" == "$inode" ]] || fail "the container's log file was replaced"
docker logs "$name" > "$t/logs" 2>&1 || fail "docker logs no longer works"
grep -q kept-20 "$t/logs" && grep -q kept-28 "$t/logs" || fail "docker logs does not show the lines that stay"
# Every number in turn, before, during and after: nothing broken, and Docker still writes there.
last="$(grep -oE '^n [0-9]+$' "$t/logs" | awk '$2 != ++i { exit 1 } END { print i }')" || fail "lines were lost or broken"
sleep 1
[[ "$(docker logs --tail 1 "$name" | cut -d' ' -f2)" -gt "$last" ]] || fail "the container's new lines are not in its log"
echo "OK  a running container's log loses only its old lines"

[[ "$(cd "$t/log" && ls auth.log* | xargs)" == "auth.log auth.log.1 auth.log.2.gz" ]] || fail "wrong files left: $(ls "$t/log")"
[[ "$(stat -c %s "$t/log/wtmp")" == $((384 * 2)) ]] && [[ "$(dd if="$t/log/wtmp" bs=1 skip=44 count=2 status=none)" == 10 ]] || fail "wtmp is wrong"
grep -qx -- '-q --rotate' "$t/journal-calls" && grep -qx -- '-q --vacuum-time=29d' "$t/journal-calls" || fail "the journal was not limited"
echo "OK  the journal, the files in /var/log and the login list are limited too"

grep -qx 'enable --now dino-trim-logs.timer' "$t/systemctl-calls" && [[ -x "$TOOL" ]] || fail "the daily job was not set up"
if command -v systemd-analyze >/dev/null; then systemd-analyze verify "$t/units/dino-trim-logs.service" "$t/units/dino-trim-logs.timer" > "$t/out" 2>&1 || fail "systemd refuses the job"; fi
./limit-logs.sh > "$t/out" 2>&1 && ./limit-logs.sh check > "$t/out" 2>&1 || fail "second run"
CONTAINERS_DIR="$t/none" "$TOOL" > "$t/out" 2>&1 && fail "a missing Docker folder passed" || true
echo "OK  the daily job is set up, a second run is fine, and a missing Docker folder is an error"
