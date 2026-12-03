# Nightly backups: pg_dump of the keycloak and ums databases plus UMS's
# signing key, kept on this server and optionally copied by rsync over SSH to
# a second server you name (it must also be in Saudi Arabia).
FROM postgres:16-alpine
RUN apk add --no-cache rsync openssh-client tzdata
COPY backup.sh restore.sh entrypoint.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/*.sh
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
