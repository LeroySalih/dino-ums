#!/usr/bin/env python3
"""Deletes log lines older than 30 days on prod-uk, because the UK privacy statement promises that
logs with IP addresses go after 30 days. Installed by limit-logs.sh, which runs it every day.

  dino-trim-logs          delete what is too old
  dino-trim-logs check    change nothing; show how old each log is, and fail if one is over 30 days

What it covers:
- every container's log (Caddy, Keycloak, UMS, the dashboard, ntfy and every app). Docker limits
  these by size only, so a quiet container keeps its lines for months.
- the system journal: SSH logins, the firewall, Tailscale.
- the text copies of it in /var/log, and the lists of logins (wtmp) and refused logins (btmp).

It runs once a day and deletes at 29 days, so nothing is over 30 when the next run comes.
"""
import gzip
import os
import re
import struct
import subprocess
import sys
import time
from datetime import datetime, timezone
from glob import glob

DAY = 86400
PROMISE = 30           # days, as in the privacy statement
KEEP = PROMISE - 1     # one less: the job runs once a day
# Ubuntu starts these files afresh each week and keeps four old ones. An old file is named by nothing
# but a number, so its last change is what tells its age: its first line is up to 8 days older.
WEEKLY = ("syslog", "auth.log", "kern.log", "user.log", "mail.log", "cron.log", "ufw.log", "fail2ban.log")
WEEK = 8
UTMP_SIZE, UTMP_TIME = 384, 340    # struct utmp in glibc: the record's length and where its time is

CONTAINERS = os.environ.get("CONTAINERS_DIR", "/var/lib/docker/containers")
LOGS = os.environ.get("LOG_DIR", "/var/log")
LINE_TIME = re.compile(rb'"time":"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)[^"]*"\}\s*$')


def line_time(line):
    m = LINE_TIME.search(line)
    return datetime.strptime(m[1].decode(), "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc).timestamp() if m else None


def docker_start(f, cutoff):
    """(where the lines to keep start, time of the first line)"""
    first, pos = None, 0
    for line in f:
        t = line_time(line)
        if t is not None:
            first = t if first is None else first
            if t >= cutoff:
                return pos, first
        pos += len(line)
    return pos, first


def cut_front(path, start):
    """Removes the first `start` bytes in place. The writer has the file open for appending, so it
    must stay the same file, and anything written meanwhile is read before the file is emptied."""
    with open(path, "r+b", buffering=0) as f, open(path, "ab", buffering=0) as end:
        f.seek(start)
        kept = bytearray()
        while chunk := f.read(1 << 20):
            kept += chunk
        f.truncate(0)
        view = memoryview(kept)
        while view:
            view = view[end.write(view):]


def container_name(folder):
    try:
        with open(os.path.join(folder, "config.v2.json"), encoding="utf-8") as f:
            return re.search(r'"Name":"/([^"]+)"', f.read())[1]
    except (OSError, TypeError):
        return os.path.basename(folder)[:12]


def containers(cutoff, trim):
    """Yields (what, time of the oldest line)."""
    for folder in sorted(glob(os.path.join(CONTAINERS, "*")), key=container_name):
        oldest = []
        for path in glob(os.path.join(folder, "*-json.log*")):
            try:
                packed = path.endswith(".gz")
                with (gzip.open if packed else open)(path, "rb") as f:
                    start, first = docker_start(f, cutoff)
                if trim and start:
                    if packed:              # can't be cut: goes when its first line is too old
                        os.unlink(path)
                        continue
                    cut_front(path, start)
                    with open(path, "rb") as f:
                        _, first = docker_start(f, cutoff)
            except FileNotFoundError:       # Docker renamed it or the container went: the next run gets it
                continue
            if first is not None:
                oldest.append(first)
        if oldest:
            yield f"container {container_name(folder)}", min(oldest)


def text_logs(cutoff, trim):
    for name in WEEKLY:
        oldest = []
        for path in glob(os.path.join(LOGS, name + ".[0-9]*")):
            begins = os.stat(path).st_mtime - WEEK * DAY
            if trim and begins < cutoff:
                os.unlink(path)
            else:
                oldest.append(begins)
        if oldest:
            yield f"{LOGS}/{name} (at most)", min(oldest)


def logins(cutoff, trim):
    for name in ("wtmp", "btmp"):
        for path in sorted(glob(os.path.join(LOGS, name)) + glob(os.path.join(LOGS, name + ".[0-9]*"))):
            if path.endswith(".gz"):
                continue
            with open(path, "rb") as f:
                data = f.read()
            times = [struct.unpack_from("<I", data, i + UTMP_TIME)[0] for i in range(0, len(data) - UTMP_SIZE + 1, UTMP_SIZE)]
            keep = next((i for i, t in enumerate(times) if t >= cutoff), len(times))
            if trim and keep:
                cut_front(path, keep * UTMP_SIZE)
                times = times[keep:]
            if times:
                yield path, times[0]


def journal(cutoff, trim):
    if trim:
        # Closes the current files first: only closed ones can be deleted.
        subprocess.run(["journalctl", "-q", "--rotate"], check=True)
        subprocess.run(["journalctl", "-q", f"--vacuum-time={KEEP}d"], check=True)
    with subprocess.Popen(["journalctl", "-q", "--no-pager", "-o", "short-unix"], stdout=subprocess.PIPE) as p:
        line = p.stdout.readline().split()
        p.kill()
    if line:
        yield "system journal", float(line[0])


def main():
    if sys.argv[1:] not in ([], ["check"]):
        sys.exit("usage: dino-trim-logs [check]")
    if os.geteuid() != 0:
        sys.exit("run with sudo.")
    if not os.path.isdir(CONTAINERS):
        sys.exit(f"no {CONTAINERS}: Docker keeps its logs somewhere else, so nothing was checked.")
    trim, now, bad = not sys.argv[1:], time.time(), False
    print(f"Oldest line in each log (none may be over {PROMISE} days):")
    for part in (containers, journal, text_logs, logins):
        try:
            for what, oldest in part(now - KEEP * DAY, trim):
                days = (now - oldest) / DAY
                over = days > PROMISE
                bad = bad or over
                print(f"   {days:5.1f} days  {what}{'   <- too old' if over else ''}")
        except (OSError, subprocess.CalledProcessError) as e:   # the other logs still get done
            bad = True
            print(f"   FAILED: {part.__name__}: {e}")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
