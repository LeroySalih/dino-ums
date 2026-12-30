# Nightly backups: pg_dump of the keycloak and ums databases plus UMS's
# signing key, encrypted with age to public keys you choose, kept on this
# server and optionally copied by rsync over SSH to a second server you name
# (it must also be in Saudi Arabia). The private key never comes here.
FROM postgres:16-alpine
RUN apk add --no-cache age curl rsync openssh-client tzdata
COPY common.sh backup.sh prune.sh restore.sh verify.sh encrypt-existing.sh entrypoint.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/*.sh
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
