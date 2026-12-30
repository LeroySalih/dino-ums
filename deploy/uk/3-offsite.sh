#!/usr/bin/env bash
# Sets up the nightly off-server copy on this server and sends the first one. Run after
# amazon-setup.sh (in AWS CloudShell). Safe to run again. Guide: deploy/uk/README.md.
#
#   sudo /opt/dino-ums/deploy/uk/3-offsite.sh
#
# The work is done by dino-offsite, which the dashboard's agent brings (version 11 or later). From
# then on the dashboard runs it every night and shows it on its Backups page.
set -euo pipefail
CONF=/etc/dino-server
FILE="$CONF/offsite.env"
TOOL=/opt/dino-webhook-agent/dino-offsite.mjs
die() { printf '\nerror: %s\n' "$*" >&2; exit 1; }
getkey() { grep -E "^$2=" "$1" 2>/dev/null | tail -n 1 | cut -d= -f2- || true; }

[[ $EUID -eq 0 ]] || die "run with sudo."
[[ -f "$TOOL" ]] || die "the agent here is too old: on the dashboard, Agents, make a new install command and run it here first."
command -v age >/dev/null || { DEBIAN_FRONTEND=noninteractive apt-get -y -q install age >/dev/null; }
if [[ ! -f "$FILE" ]]; then
  recipients="$(. "$CONF/settings.env" && printf '%s' "${BACKUP_AGE_RECIPIENTS:-}")"
  [[ "$recipients" == age1* ]] || die "no BACKUP_AGE_RECIPIENTS (the PUBLIC key, age1...) in $CONF/settings.env."
  install -d -m 700 "$CONF"
  (umask 077; cat > "$FILE" <<EOT
# The nightly off-server copy (made by deploy/uk/3-offsite.sh). Root only; never paste it anywhere.
# The three empty values are printed by amazon-setup.sh. This key can only ADD copies.
S3_BUCKET=
S3_KEY_ID=
S3_SECRET=
S3_REGION=eu-west-2
# The PUBLIC half of the backup key. The private half is only in Apple Passwords.
BACKUP_AGE_RECIPIENTS="$recipients"
EOT
  )
fi
chown root:root "$FILE"; chmod 600 "$FILE"
for k in S3_BUCKET S3_KEY_ID S3_SECRET; do
  [[ -n "$(getkey "$FILE" "$k")" ]] || die "fill in the three values from amazon-setup.sh, then run this again:
   sudoedit $FILE"
done
# How many days after a copy is sent it is surely gone from Amazon: the dashboard works out the oldest backup that could
# still be restored from it. amazon-setup.sh deletes on day 13 and its first version did on day 16; Amazon can
# run late, so two days to spare. restore-test.sh checks it against amazon-setup.sh.
DELETED_AFTER=18
if [[ "$(grep -E '^OFFSITE_DELETED_AFTER_DAYS=' "$FILE" || true)" != "OFFSITE_DELETED_AFTER_DAYS=$DELETED_AFTER" ]]; then
  new="$(mktemp "$CONF/.offsite.XXXXXX")"; chmod 600 "$new"
  { grep -v '^OFFSITE_DELETED_AFTER_DAYS=' "$FILE" || true; echo "OFFSITE_DELETED_AFTER_DAYS=$DELETED_AFTER"; } > "$new"
  mv "$new" "$FILE"
fi
echo "== Sending the first copy"
node "$TOOL" run | tail -n 1 | grep -q '"ok":true' || die "the copy was not sent; see above, or run: sudo node $TOOL run"
echo
echo "Set up. The dashboard sends one every night (Backups page), after the daily backups."
echo "It doesn't know about this first one: press Copy now there, so the page shows it works."
