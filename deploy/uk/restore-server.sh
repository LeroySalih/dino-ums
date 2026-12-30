#!/usr/bin/env bash
# Brings a wiped UK server back from its newest off-server copy. Guide: deploy/uk/README.md,
# "Restoring a lost server". Run it twice, on a freshly installed Ubuntu:
#
#   1st run, as root:       downloads and checks the copy, puts the settings back, then runs 1-harden.sh
#   (log in as your admin user, run 1-harden.sh again: keys only)
#   2nd run, with sudo:     puts back the secrets, code, certificates, UMS, Keycloak, the dashboard,
#                           the agent and the apps, then checks they answer
#
# You need, from Apple Passwords: the restore key for Amazon (1st run only) and the backup's private
# key (both runs). Paste them only into this terminal: nothing is shown, and the private key is kept
# in memory (/dev/shm) and removed when the script ends.
#
# For a private app it also asks for a read-only GitHub token (Enter skips that app). It is not kept.
#
# It refuses to run on a server where UMS is already running.
#
# To PRACTISE, on a separate temporary server: restore-server.sh --practice (1st run only; the 2nd run
# remembers). Everything comes back, but this second copy can't act as the real server: it has its own
# name, its containers can't reach the internet (no emails, payments, notifications or webhooks), the
# agent stays off and without its token, and no off-server copies are sent. The checks at the end look
# at this server, not at the live one. Delete the server afterwards: it holds real people's data.
set -euo pipefail
WORK="${WORK:-/var/lib/dino-restore}"
SERVER="${SERVER:-prod-uk}"
REGION="${REGION:-eu-west-2}"
UMS_DIR=/opt/dino-ums
STACK=/opt/dino-webhook/servers/prod-uk
AGENT=/opt/dino-webhook-agent

say()  { printf '\n\033[1m== %s\033[0m\n' "$*"; }
ok()   { printf '   ok: %s\n' "$*"; }
notes=()
warn() { printf '   \033[33mwarning:\033[0m %s\n' "$*"; notes+=("$*"); }
die()  { printf '\n\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }
[[ $EUID -eq 0 ]] || die "run with sudo (or as root)."

practice=""
case "${1:-}" in "") ;; --practice) practice=1 ;; *) die "usage: restore-server.sh [--practice]" ;; esac
if [[ -f "$WORK/copy" ]]; then
  [[ -z "$practice" || -f "$WORK/practice" ]] || die "the first run here was a real restore, not a practice."
  [[ ! -f "$WORK/practice" ]] || practice=1
elif [[ -n "$practice" && -e /etc/dino-server/secrets.env ]]; then
  die "this server has been set up before. Practise only on a new, temporary one."
fi

if command -v docker >/dev/null && [[ -n "$(docker ps -q --filter label=com.docker.compose.service=ums)" ]]; then
  die "UMS is running on this server. This script is only for a freshly installed one; to go back to an older backup, use the dashboard's Backups page."
fi

keyfile="$(mktemp /dev/shm/restore-XXXXXX)"; chmod 600 "$keyfile"
trap 'rm -f "$keyfile"' EXIT
ask_key() {
  local k
  read -r -s -p "Paste the backup's private key (AGE-SECRET-KEY-...) and press Enter: " k; echo
  k="${k//[[:space:]]/}"
  [[ "$k" =~ ^AGE-SECRET-KEY-1[A-Z0-9]+$ ]] || die "that is not one age private key."
  printf '%s\n' "$k" > "$keyfile"
}
open() { age --decrypt -i "$keyfile" "$copy/$1"; }                # an encrypted part, decrypted to stdout
# The backup key as the dashboard's backup tool reads it on standard input. printf is part of the shell, so the
# key is in no list of running programs, and nothing is written.
app_key() { local k; k="$(<"$keyfile")"; printf '{"key":"%s"}\n' "$k"; }
# An app with its own database on UMS's Postgres: makes it, empty, with its logins, from the passwords in the app's
# restored .env. Prints why if it can't, never a password. An empty jobs= line is as good as none.
app_database() { # name dir
  local k v lines="" script="$UMS_DIR/deploy/scripts/app-database.sh"
  [[ -x "$script" ]] || { echo "the UMS version in this copy can't make apps' databases yet"; return 1; }
  for k in owner=DB_OWNER_PASSWORD app=DB_PASSWORD jobs=DB_JOBS_PASSWORD; do
    v="$(sed -n "s/^${k#*=}=//p" "$2/.env" 2>/dev/null | tail -n 1)"; v="${v%$'\r'}"
    if [[ -z "$v" ]]; then [[ $k == jobs=* ]] && continue; echo "${k#*=} is missing from $2/.env"; return 1; fi
    [[ "$v" =~ ^[A-Za-z0-9_-]{32,}$ ]] || { echo "${k#*=} in $2/.env is not a password the dashboard made"; return 1; }
    lines+="${k%%=*}=$v"$'\n'
  done
  printf '%s' "$lines" | sudo -u deploy "$script" "$1" > "$WORK/$1-database.log" 2>&1 || { tail -n 1 "$WORK/$1-database.log"; return 1; }
}
# Puts an app's data back with the dashboard's backup tool. If that fails, prints the reason it gives, without
# the backup key or any password from the app's .env.
app_restore() { # name backup dir
  sudo -u deploy "${node:-node}" "$AGENT/dino-backup.mjs" restore "$1" "$2" < <(app_key) > "$WORK/$1-data.json" 2>"$WORK/$1-data.log" && return 0
  node -e 'const fs=require("fs"),read=(f)=>{try{return fs.readFileSync(f,"utf8")}catch{return ""}}; const [out,key,env]=process.argv.slice(1).map(read);
    let t; try { t=JSON.parse(out.trim().split("\n").pop()).error } catch {}
    t=String(t||"it gave no reason").replace(/AGE-SECRET-KEY-[A-Z0-9]*|SCRAM-SHA-256[\w$+\/=:]*/gi,"(hidden)");
    for (const x of [key.trim(),...[...env.matchAll(/^\w*(?:PASSWORD|SECRET|TOKEN|KEY)\w*=(.+)$/gm)].map(m=>m[1].trim().replace(/^(["\x27])(.*)\1$/,"$2"))].filter(x=>x.length>5).sort((a,b)=>b.length-a.length)) t=t.split(x).join("(hidden)");
    console.log(t.replace(/[\x00-\x1f\x7f]+/g," ").slice(0,900))' "$WORK/$1-data.json" "$keyfile" "$3/.env"
  return 1
}
field() { node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const v=eval("(m)=>"+process.argv[2])(m); for (const x of [].concat(v)) console.log(x)' "$copy/manifest.json" "$1"; }

# ===========================================================================  first run
if [[ ! -f "$WORK/copy" ]]; then
  say "Tools"
  apt-get -q update >/dev/null
  DEBIAN_FRONTEND=noninteractive apt-get -y -q install age curl nodejs >/dev/null
  ok "age, curl, Node.js"

  say "The copy, from Amazon (London)"
  read -r -p "Bucket: " bucket
  read -r -p "Key ID (the RESTORE key): " id
  read -r -s -p "Secret key: " secret; echo
  [[ "$bucket" =~ ^[a-z0-9][a-z0-9-]+$ && "$id" =~ ^[A-Za-z0-9]+$ && "$secret" =~ ^[A-Za-z0-9/+=]+$ ]] || die "the bucket, key ID or secret has a character it should not have."
  base="${S3_ENDPOINT:-https://$bucket.s3.$REGION.amazonaws.com}"; [[ -z "${S3_ENDPOINT:-}" ]] || base="$S3_ENDPOINT/$bucket"
  s3() { # path-or-query [curl options]; the login goes in on stdin, never on the command line
    printf 'user = "%s:%s"\n' "$id" "$secret" | curl -sS --fail-with-body --retry 3 --aws-sigv4 "aws:amz:$REGION:s3" -K - "${@:2}" "$base/$1"
  }
  list="$(s3 "?delimiter=%2F&list-type=2&prefix=$SERVER%2F")" || die "Amazon refused: $(grep -oE '<(Code|Message)>[^<]*' <<<"$list" | cut -d'>' -f2 | paste -sd' ')"
  mapfile -t ids < <(grep -oE "<Prefix>$SERVER/20[0-9]{6}T[0-9]{6}Z/</Prefix>" <<<"$list" | grep -oE '20[0-9]{6}T[0-9]{6}Z' | sort -r)
  (( ${#ids[@]} )) || die "there are no copies of $SERVER in $bucket."
  echo "   Copies (UTC), newest first:"; printf '     %s\n' "${ids[@]}"
  read -r -p "Which one? Press Enter for the newest: " pick
  if [[ -n "$pick" ]]; then printf '%s\n' "${ids[@]}" | grep -qxF "$pick" || die "$pick is not in the list."; ids=("$pick"); fi
  install -d -m 700 "$WORK"
  # The FIRST version of a file is the one the nightly copy sent. Someone holding the server's key
  # could send a second one over it, but can't touch the first (it is locked), so always take that.
  first() { # name: its first version, from the list in $versions
    node -e 'const [f,k]=process.argv.slice(1); const v=[...require("fs").readFileSync(f,"utf8").matchAll(/<Version>([\s\S]*?)<\/Version>/g)].map(m=>Object.fromEntries([...m[1].matchAll(/<(Key|VersionId|LastModified)>([^<]*)</g)].map(x=>[x[1],x[2]]))).filter(x=>x.Key===k).sort((a,b)=>a.LastModified<b.LastModified?-1:1); if(!v.length) process.exit(1); console.log(encodeURIComponent(v[0].VersionId))' "$versions" "$SERVER/$ts/$1"
  }
  fetch() { local v; v="$(first "$1")" && s3 "$SERVER/$ts/$1?versionId=$v" -o "$copy/$1"; }
  versions="$WORK/versions.xml"; found=""
  for ts in "${ids[@]}"; do
    copy="$WORK/$ts"; install -d -m 700 "$copy"
    s3 "?prefix=$SERVER%2F$ts%2F&versions=" -o "$versions" || die "Amazon did not list $ts."
    if fetch manifest.json; then found=1; break; fi
    warn "$ts was never finished, so it is skipped"
  done
  [[ -n "$found" ]] || die "none of the copies is complete."
  field 'm.files.map(f=>f.name+" "+f.sha256)' > "$WORK/files" || die "the copy's list of files is damaged."
  while read -r name sum; do
    [[ "$name" =~ ^[A-Za-z0-9._-]+$ && "$sum" =~ ^[0-9a-f]{64}$ ]] || die "the copy's list of files is damaged."
    fetch "$name" || die "could not download $name."
    echo "$sum  $copy/$name" | sha256sum -c --quiet || die "$name arrived damaged. Run this again, or choose an older copy."
    ok "$name"
  done < "$WORK/files"

  say "The private key"
  ask_key
  open server.tar.age | tar -t >/dev/null 2>&1 || die "that key does not open this copy. Nothing was changed."
  ok "it opens the copy"
  # Only what 1-harden.sh needs; the rest waits for the second run.
  open server.tar.age | tar -C / -xp etc/dino-server
  rm -f /etc/dino-server/.hardened-*
  ok "/etc/dino-server is back (settings and secrets)"
  if [[ -n "$practice" ]]; then
    sed -i "s/^SERVER_NAME=.*/SERVER_NAME=$SERVER-practice/" /etc/dino-server/settings.env
    grep -qx "SERVER_NAME=$SERVER-practice" /etc/dino-server/settings.env || die "could not give this server its own name."
    rm -f /etc/dino-server/offsite.env
    touch "$WORK/practice"
    ok "practice: this server is $SERVER-practice, and sends no copies"
  fi
  date +%s > "$WORK/started"
  cp "$0" "$WORK/restore-server.sh"   # the code may go back to a commit without this script
  echo "$copy" > "$WORK/copy"
  rm -f "$keyfile"
  [[ -z "${SKIP_HARDEN:-}" ]] || exit 0
  say "Now 1-harden.sh. After its second run, continue with:  sudo $WORK/restore-server.sh"
  exec "$(cd "$(dirname "$0")" && pwd)/1-harden.sh"
fi

# ===========================================================================  second run
[[ -n "${SKIP_HARDEN:-}" || -f /etc/dino-server/.hardened-2 ]] || die "run 1-harden.sh again first, logged in as your admin user with your key."
copy="$(cat "$WORK/copy")"
say "Restoring the copy $(basename "$copy")"
ask_key
open server.tar.age | tar -t > "$WORK/names" || die "that key does not open this copy. Nothing was changed."

if [[ -n "$practice" ]]; then
  say "Practice: keep this copy away from the internet"
  # Before any container starts, and at every boot before Docker: what a container starts towards
  # anywhere but another container is dropped. Images are fetched and built outside these networks.
  cat > /usr/local/sbin/dino-practice-block <<'EOF'
#!/bin/sh
# Written by restore-server.sh --practice: containers here can't reach the internet.
set -e
for t in iptables ip6tables; do
  $t -S >/dev/null 2>&1 || { [ $t = ip6tables ] && continue; exit 1; }
  $t -N DOCKER-USER 2>/dev/null || true
  $t -C DOCKER-USER -i br-+ ! -o br-+ -m conntrack --ctstate NEW -j DROP 2>/dev/null ||
    $t -I DOCKER-USER -i br-+ ! -o br-+ -m conntrack --ctstate NEW -j DROP
done
EOF
  chmod 755 /usr/local/sbin/dino-practice-block
  /usr/local/sbin/dino-practice-block
  iptables -C FORWARD -j DOCKER-USER 2>/dev/null || die "Docker's firewall is not the usual one here, so the containers can't be kept off the internet. Nothing was started."
  if [[ -z "${SKIP_SYSTEMD:-}" ]]; then
    printf '[Unit]\nDescription=Practice restore: containers can not reach the internet\nBefore=docker.service\n[Service]\nType=oneshot\nRemainAfterExit=yes\nExecStart=/usr/local/sbin/dino-practice-block\n[Install]\nWantedBy=multi-user.target\nRequiredBy=docker.service\n' > /etc/systemd/system/dino-practice-block.service
    systemctl daemon-reload; systemctl enable --now dino-practice-block >/dev/null 2>&1 || die "the block would not survive a restart. Nothing was started."
  fi
  ok "no emails, payments, notifications or webhooks can leave"
fi

say "Users"
id deploy >/dev/null 2>&1 || useradd --system --create-home --shell /bin/bash deploy
id dino-agent >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin dino-agent
usermod -aG docker deploy
git config --system --get-all safe.directory | grep -qx '*' || git config --system --add safe.directory '*'
ok "deploy and dino-agent"

say "Settings, secrets and keys"
# Everything outside the apps' own folders; those are cloned first, below.
mapfile -t dirs < <(field 'Object.values(m.apps).map(a=>a.dir)')
skip=(--exclude='etc/dino-server/.hardened-*'); for d in "${dirs[@]}"; do skip+=(--exclude="${d#/}"); done
[[ -z "$practice" ]] || skip+=(--exclude=etc/dino-server --exclude=etc/dino-webhook-agent/token)
open server.tar.age | tar -C / -xp "${skip[@]}"
ok "in place"

say "Code, at the versions that were running"
# git as deploy. A private repo's token goes in on stdin and to git from the environment, as in
# dino-app: never an argument, never on disk.
token=""
as_deploy() {
  if [[ -n "$token" ]]; then
    printf 'AUTHORIZATION: basic %s\n' "$(printf 'x-access-token:%s' "$token" | base64 -w0)" | sudo -u deploy sh -c \
      'IFS= read -r H; export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.https://github.com/.extraheader GIT_CONFIG_VALUE_0="$H"; unset H; exec "$@" </dev/null' sh "$@"
  else sudo -u deploy env GIT_TERMINAL_PROMPT=0 "$@" </dev/null; fi
}
clone() { # name dir remote ssh
  as_deploy ${4:+env GIT_SSH_COMMAND="$4"} git clone -q "$3" "$2" 2>"$WORK/clone.log" && return 0
  [[ -z "$token" && -z "$4" && "$3" == https://github.com/* ]] || return 1
  echo "   $1 is not public. Paste a GitHub token that can read it (fine-grained, Contents: read-only,"
  read -r -s -p "   from github.com/settings/personal-access-tokens), or press Enter to leave it out: " token; echo
  [[ "$token" =~ ^[A-Za-z0-9_]{20,}$ ]] || { token=""; return 1; }
  as_deploy git clone -q "$3" "$2" 2>"$WORK/clone.log" || { token=""; return 1; }
}
skipped=" "
while IFS=$'\t' read -r -u 3 name dir remote branch sha ssh; do
  if [[ ! -d "$dir/.git" ]]; then
    install -d -o deploy -g deploy "$dir"
    if ! clone "$name" "$dir" "$remote" "$ssh"; then
      [[ "$name" != ums && "$name" != dino-webhook ]] || die "could not download $name from $remote: $(tail -n 1 "$WORK/clone.log")"
      rmdir "$dir" 2>/dev/null || true
      skipped+="$name "
      install -d -m 700 "$WORK/left-out"
      ! grep -q "^${dir#/}/" "$WORK/names" || open server.tar.age | tar -C "$WORK/left-out" -xp --wildcards "${dir#/}/*"
      warn "$name was left out: its code could not be downloaded. Set it up with Add repo, put its settings back from $WORK/left-out$dir, then restore its database on the Backups page"
      continue
    fi
  fi
  chown -R deploy:deploy "$dir"
  [[ -z "$ssh" ]] || sudo -u deploy git -C "$dir" config core.sshCommand "$ssh"
  sudo -u deploy git -C "$dir" remote set-url origin "$remote"
  as_deploy git -C "$dir" fetch -q origin 2>"$WORK/clone.log" || die "$name: could not reach $remote: $(tail -n 1 "$WORK/clone.log")"
  [[ "$branch" != HEAD ]] || branch=main
  sudo -u deploy git -C "$dir" checkout -q -f -B "$branch" "$sha" || die "$name: GitHub does not have ${sha:0:7} any more."
  sudo -u deploy git -C "$dir" branch -q --set-upstream-to="origin/$branch" "$branch" 2>/dev/null || true
  ok "$name ${sha:0:7}"
done 3< <(field 'Object.entries(m.apps).map(([n,a])=>[n,a.dir,a.remote,a.branch,a.sha,a.ssh??""].join("\t"))')
inside=(); for d in "${dirs[@]}"; do [[ -d "$d/.git" ]] && grep -q "^${d#/}/" "$WORK/names" && inside+=("${d#/}/*"); done
(( ! ${#inside[@]} )) || open server.tar.age | tar -C / -xp --wildcards "${inside[@]}"
ok "each app's own settings (.env)"

say "Certificates and the dashboard's data"
project="$(grep -E '^COMPOSE_PROJECT_NAME=' "$UMS_DIR/deploy/.env" | cut -d= -f2)"
for f in "$copy"/volume-*.tar.age; do
  [[ -e "$f" ]] || continue
  v="$(basename "$f" .tar.age)"; v="${v#volume-}"
  [[ "$v" == "${project}_"* ]] || { warn "volume $v is not one of $project's, so it was left out"; continue; }
  docker volume create --label "com.docker.compose.project=$project" --label "com.docker.compose.volume=${v#"${project}"_}" "$v" >/dev/null
  open "$(basename "$f")" | tar -C "$(docker volume inspect -f '{{.Mountpoint}}' "$v")" --numeric-owner -xp
  ok "$v"
done

say "UMS and Keycloak (the first build takes several minutes)"
compose_all() { (cd "$STACK" && sudo -u deploy docker compose "$@"); }
compose_all build --quiet
compose_all up -d --wait --wait-timeout 300 postgres
if [[ -n "$practice" ]] && compose_all exec -T postgres nc -z -w 5 1.1.1.1 443 >/dev/null 2>&1; then
  compose_all stop postgres; die "a container can still reach the internet, so the practice stops here."
fi
# The backup container starts only after the restore: version 1.0's backs up at its start whatever is there, and an
# empty backup would then be the newest one, here and in the next off-server copy.
backups="$(grep -E '^BACKUP_DIR=' "$UMS_DIR/deploy/.env" | cut -d= -f2- | tr -d '"' || true)"
backups="$(cd "$UMS_DIR/deploy" && realpath -m "${backups:-backups}")"
install -d "$backups"
open ums.tar.age | tar -C "$backups" --numeric-owner -xp
ts="$(field 'm.backups.find(b=>b.kind==="ums").backup')"
# UMS's own restore: checks the files, puts both databases back, then starts everything.
(cd "$UMS_DIR/deploy" && scripts/restore.sh -k "$keyfile" "$ts" <<<restore) || die "UMS's restore failed; see above. It is safe to run this script again."
wait_healthy() {
  local cid s
  for _ in $(seq 1 60); do
    cid="$(compose_all ps -q "$1" 2>/dev/null)"
    s="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null || true)"
    [[ "$s" == healthy ]] && { ok "$1 is healthy"; return 0; }
    sleep 5
  done
  warn "$1 is not healthy after 5 minutes: cd $STACK && sudo -u deploy docker compose logs --tail 50 $1"
}
wait_healthy keycloak; wait_healthy ums

say "The dashboard and its agent"
compose_all up -d
wait_healthy dashboard
unit=/etc/systemd/system/dino-webhook-agent.service
node="$(sed -n 's/^ExecStart=\([^ ]*\) .*/\1/p' "$unit" 2>/dev/null || true)"
backup_dir="$(node -e 'console.log(JSON.parse(require("fs").readFileSync("/etc/dino-webhook-agent/agent.json","utf8")).backupDir ?? "/var/backups/dino")')"
install -d -m 700 -o deploy -g deploy "$backup_dir"
if [[ -n "$node" && -x "$node" ]]; then
  chown -R root:root "$AGENT"; [[ -n "$practice" ]] || chown dino-agent:dino-agent /etc/dino-webhook-agent/token
  if [[ -n "$practice" ]]; then rm -f "$unit"; ok "practice: the agent is not started, so the live dashboard only talks to the live server"
  elif [[ -z "${SKIP_SYSTEMD:-}" ]]; then systemctl daemon-reload; systemctl enable --now dino-webhook-agent >/dev/null 2>&1 && ok "the agent is running" || warn "the agent did not start: journalctl -u dino-webhook-agent"; fi
else warn "the agent expects Node.js at ${node:-an unknown place}: make a new install command on the dashboard (Agents) and run it here"; fi
# Deletes the apps' backups before 14 days also while the agent or the dashboard is off (made by the agent's installer).
expire=dino-backup-expire.timer
if [[ -z "$practice${SKIP_SYSTEMD:-}" && -f "/etc/systemd/system/$expire" ]]; then systemctl enable --now "$expire" >/dev/null 2>&1 && ok "old backups are deleted on time" || warn "old backups may stay too long: systemctl status $expire"; fi

# Before the apps start: one with its own database there makes its tables as it starts, and its data comes after that.
no_database=" "
while IFS=$'\t' read -r name dir kind; do
  [[ "$skipped" != *" $name "* ]] || continue
  [[ "$kind" == postgres ]] || node -e 'process.exit(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).postgres?0:1)' "$dir/deploy/dino-app.json" 2>/dev/null || continue
  if reason="$(app_database "$name" "$dir")"; then ok "$name: its own database and logins, still empty"
  else no_database+="$name "; warn "$name was not started, because its database could not be made: $reason. Run the Database step for it on the dashboard, press Redeploy now, then restore its backup on the Backups page"; fi
done < <(field 'Object.entries(m.apps).filter(([n])=>n!=="ums").map(([n,a])=>[n,a.dir,m.backups.find(b=>b.app===n)?.kind??"none"].join("\t"))')

say "Apps"
while IFS=$'\t' read -r name branch sha; do
  [[ "$name" != ums && "$name" != dino-webhook && "$skipped$no_database" != *" $name "* ]] || continue
  # The app's own deploy, held to the version that was running (never something newer and unapproved).
  if printf '%s\n' "$token" | sudo -u deploy "${node:-node}" "$AGENT/agent.mjs" --run "$name" DEPLOY_BRANCH="$branch" DEPLOY_SHA="$sha" ${token:+DEPLOY_GIT_STDIN=1} > "$WORK/$name.log" 2>&1; then ok "$name is running"
  else warn "$name did not start by itself (log: $WORK/$name.log): press Redeploy now for it on the dashboard"; fi
done < <(field 'Object.entries(m.apps).map(([n,a])=>[n,a.branch,a.sha].join("\t"))')
while IFS=$'\t' read -r name id dir; do
  [[ -n "$name" ]] || continue
  install -d -m 700 -o deploy -g deploy "$backup_dir/$name"
  open "app-$name.tar.age" | tar -C "$backup_dir/$name" -xp
  chown -R deploy:deploy "$backup_dir/$name"
  [[ "$skipped$no_database" != *" $name "* ]] || continue
  if reason="$(app_restore "$name" "$id" "$dir")"; then ok "$name: its database from $id"
  else warn "$name: its database is NOT back yet: $reason (log: $WORK/$name-data.log). Once the app runs, restore $id on the dashboard's Backups page"; fi
done < <(field 'm.backups.filter(b=>b.kind!=="ums").map(b=>[b.app,b.backup,m.apps[b.app]?.dir??""].join("\t"))')
if [[ -x /opt/ntfy/install.sh ]]; then /opt/ntfy/install.sh > "$WORK/ntfy.log" 2>&1 && ok "ntfy" || warn "ntfy did not start (log: $WORK/ntfy.log)"; fi
# The version that was running may be older than this script.
if [[ -z "${SKIP_SYSTEMD:-}" && -x "$UMS_DIR/deploy/uk/limit-logs.sh" ]]; then "$UMS_DIR/deploy/uk/limit-logs.sh" > "$WORK/logs.log" 2>&1 && ok "logs are kept for 30 days at most" || warn "the 30-day limit on logs is not set up (log: $WORK/logs.log)"; fi

say "Checks"
counts="$(compose_all exec -T postgres psql -U postgres -d ums -tAc "select (select count(*) from person)||' people and '||(select count(*) from school)||' schools'" 2>/dev/null || true)"
if [[ -z "$counts" ]]; then warn "could not count the people and schools in UMS"
elif [[ "$counts" == "0 people"* ]]; then warn "UMS has $counts: this copy was made of an EMPTY UMS. Don't open this server: start again on a fresh one and choose an older copy"
else
  ok "UMS has $counts"
  # So that the next off-server copy holds what is here now.
  if compose_all exec -T backup /usr/local/bin/backup.sh </dev/null > "$WORK/ums-backup.log" 2>&1; then ok "UMS has a new backup"
  else warn "UMS has no new backup (log: $WORK/ums-backup.log). Before the next off-server copy: cd $UMS_DIR/deploy && sudo -u deploy scripts/backup-now.sh"; fi
fi
if [[ -z "${SKIP_CHECKS:-}" ]]; then
  mapfile -t sites < <(cat /etc/dino-caddy/apps/*.caddy 2>/dev/null | grep -oE '^[a-z0-9-]+(\.[a-z0-9-]+)+' | sort -u)
  # In a practice the real addresses lead to the live server, which would answer and prove nothing.
  if [[ -n "$practice" ]] && ! grep -q '# dino practice' /etc/hosts; then
    echo "127.0.0.1 $(grep -hE '^(UMS|AUTH|DASHBOARD)_DOMAIN=' "$UMS_DIR/deploy/.env" | cut -d= -f2 | paste -sd' ') ${sites[*]} # dino practice" >> /etc/hosts
  fi
  for key in UMS_DOMAIN AUTH_DOMAIN DASHBOARD_DOMAIN; do
    h="$(grep -E "^$key=" "$UMS_DIR/deploy/.env" | cut -d= -f2)"; p=/health; [[ $key == AUTH_DOMAIN ]] && p=/realms/mrsalih/.well-known/openid-configuration
    if curl -fsS --retry 5 --retry-all-errors --max-time 15 -o /dev/null "https://$h$p"; then ok "https://$h answers"; else warn "https://$h does not answer yet"; fi
  done
  for h in "${sites[@]}"; do
    if curl -fsS --retry 5 --retry-all-errors --max-time 15 -o /dev/null "https://$h/"; then ok "https://$h answers"; else warn "https://$h does not answer yet"; fi
  done
fi
if (( ${#notes[@]} )); then
  printf '\nRestored, but look at these:\n'; printf '  - %s\n' "${notes[@]}"
else printf '\nRestored, from the copy of %s.\n' "$(basename "$copy")"; fi
mins=$(( ($(date +%s) - $(cat "$WORK/started" 2>/dev/null || date +%s)) / 60 ))
if [[ -n "$practice" ]]; then
  cat <<EOF

The practice is done, $mins minutes after the copy arrived. This server holds real people's data, so now:
  - Fasthosts panel:            delete this server (not $SERVER)
  - Tailscale admin console:    delete $SERVER-practice (not $SERVER)
  - GitHub, if you made one:    delete the token
EOF
  exit 0
fi
cat <<EOF

It took $mins minutes from when the copy arrived.
Before you open the firewall for schools (GDPR rule 31): someone deleted after the copy of $(basename "$copy") was
made is back. Look at the rights log and the privacy mailbox since then, and delete them again at Site admin > People.
Next: sign in to the dashboard and look at the apps and the Backups page. Press Back up now for each app, then Copy now. Then:
  - Add repo, Connect GitHub:       the dashboard's GitHub key is not in the copy
  - delete the downloaded copy:     sudo rm -r $WORK
  - Fasthosts firewall panel:       remove TCP 22 and 2224 again; in ufw: sudo ufw delete allow 22/tcp
  - Tailscale admin console:        delete the old machine, and disable key expiry on the new one
EOF
