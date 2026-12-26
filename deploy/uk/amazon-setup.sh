#!/usr/bin/env bash
# Amazon's side of the nightly off-server copy: run once, in AWS CloudShell, signed in to the AWS
# console with the region set to Europe (London). Guide: deploy/uk/README.md, "The off-server copy".
#
#   bash amazon-setup.sh              make everything (safe to run again)
#   bash amazon-setup.sh --new-keys   also replace both access keys (the old ones stop working)
#
# It makes:
#   - one private bucket in London. Every file in it is locked for 12 days (Object Lock, compliance
#     mode: nobody can delete or change it early, not even the account's owner) and removed by
#     Amazon on the 13th, so it is gone within the 14 days the GDPR documents promise
#   - a user for the server, which can ONLY ADD files under <server>/: not read, list or delete
#   - a user for restoring, which can only read
# What arrives there is already encrypted with your backup key, which Amazon never sees.
set -euo pipefail
export AWS_DEFAULT_REGION=eu-west-2 AWS_PAGER=""
SERVER="${SERVER:-prod-uk}"
DAYS=12

say() { printf '\n== %s\n' "$*"; }
ok()  { printf '   ok: %s\n' "$*"; }
die() { printf '\nerror: %s\n' "$*" >&2; exit 1; }
[[ "$SERVER" =~ ^[a-z0-9][a-z0-9-]{1,30}$ ]] || die "SERVER must be lower-case letters, digits and hyphens."
[[ -z "${1:-}" || "$1" == --new-keys ]] || die "unknown option $1."

account="$(aws sts get-caller-identity --query Account --output text)" || die "not signed in to AWS: run this in AWS CloudShell."
bucket="${BUCKET:-$SERVER-copies-$account}"
writer="$SERVER-copy-add-only"
reader="$SERVER-copy-restore"

say "Bucket $bucket (London)"
if aws s3api head-bucket --bucket "$bucket" >/dev/null 2>&1; then ok "already there"
else
  aws s3api create-bucket --bucket "$bucket" --object-lock-enabled-for-bucket \
    --create-bucket-configuration LocationConstraint=eu-west-2 >/dev/null
  ok "made"
fi
[[ "$(aws s3api get-bucket-location --bucket "$bucket" --query LocationConstraint --output text)" == eu-west-2 ]] || die "$bucket is not in London."
aws s3api put-public-access-block --bucket "$bucket" --public-access-block-configuration \
  BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
ok "never public"
aws s3api put-object-lock-configuration --bucket "$bucket" --object-lock-configuration \
  "{\"ObjectLockEnabled\":\"Enabled\",\"Rule\":{\"DefaultRetention\":{\"Mode\":\"COMPLIANCE\",\"Days\":$DAYS}}}" >/dev/null
ok "each file is locked for $DAYS days"
# Amazon rounds each step up to the next midnight (UTC). A copy made on day 0 is hidden on day
# DAYS-1, and that version is deleted for good from midnight at the start of day DAYS+1, just after
# its lock ends on day DAYS. That leaves a day to spare before 14, as Amazon can run a little late.
aws s3api put-bucket-lifecycle-configuration --bucket "$bucket" --lifecycle-configuration "{\"Rules\":[
  {\"ID\":\"remove-old-copies\",\"Status\":\"Enabled\",\"Filter\":{\"Prefix\":\"\"},\"Expiration\":{\"Days\":$((DAYS - 2))},
   \"NoncurrentVersionExpiration\":{\"NoncurrentDays\":1},\"AbortIncompleteMultipartUpload\":{\"DaysAfterInitiation\":1}},
  {\"ID\":\"remove-empty-markers\",\"Status\":\"Enabled\",\"Filter\":{\"Prefix\":\"\"},\"Expiration\":{\"ExpiredObjectDeleteMarker\":true}}]}" >/dev/null
ok "and removed after that"
aws s3api put-bucket-policy --bucket "$bucket" --policy "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Sid\":\"HttpsOnly\",
  \"Effect\":\"Deny\",\"Principal\":\"*\",\"Action\":\"s3:*\",\"Resource\":[\"arn:aws:s3:::$bucket\",\"arn:aws:s3:::$bucket/*\"],
  \"Condition\":{\"Bool\":{\"aws:SecureTransport\":\"false\"}}}]}"
ok "https only"

say "Users"
user() { # name policy-json
  aws iam get-user --user-name "$1" >/dev/null 2>&1 || aws iam create-user --user-name "$1" >/dev/null
  aws iam put-user-policy --user-name "$1" --policy-name copies --policy-document "$2"
  ok "$1"
}
user "$writer" "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"s3:PutObject\",\"Resource\":\"arn:aws:s3:::$bucket/$SERVER/*\"}]}"
user "$reader" "{\"Version\":\"2012-10-17\",\"Statement\":[
  {\"Effect\":\"Allow\",\"Action\":[\"s3:ListBucket\",\"s3:ListBucketVersions\"],\"Resource\":\"arn:aws:s3:::$bucket\"},
  {\"Effect\":\"Allow\",\"Action\":[\"s3:GetObject\",\"s3:GetObjectVersion\"],\"Resource\":\"arn:aws:s3:::$bucket/*\"}]}"

key() { # user: prints "id secret", or nothing if it has a key already
  local old
  old="$(aws iam list-access-keys --user-name "$1" --query 'AccessKeyMetadata[].AccessKeyId' --output text)"
  if [[ -n "$old" && "$old" != None ]]; then
    [[ "$2" == --new-keys ]] || return 0
    for k in $old; do aws iam delete-access-key --user-name "$1" --access-key-id "$k"; done
  fi
  aws iam create-access-key --user-name "$1" --query 'AccessKey.[AccessKeyId,SecretAccessKey]' --output text
}
add="$(key "$writer" "${1:-}")"; restore="$(key "$reader" "${1:-}")"
cat <<EOF

Done. Never paste the lines below into a chat.
EOF
if [[ -n "$add" ]]; then cat <<EOF

1. FOR THE SERVER (it can only add copies). These go in /etc/dino-server/offsite.env:

S3_BUCKET=$bucket
S3_KEY_ID=$(cut -f1 <<<"$add")
S3_SECRET=$(cut -f2 <<<"$add")
EOF
else echo "The server's key was made before and is not shown again. To replace both keys: bash $0 --new-keys"; fi
if [[ -n "$restore" ]]; then cat <<EOF

2. FOR APPLE PASSWORDS (needed to restore; never put it on the server). Title "$SERVER restore, Amazon":

Bucket       $bucket
Key ID       $(cut -f1 <<<"$restore")
Secret key   $(cut -f2 <<<"$restore")

Save it now: Amazon never shows the secret again. Then clear this screen.
EOF
else echo "The restore key was made before and is not shown again. To replace both keys: bash $0 --new-keys"; fi
