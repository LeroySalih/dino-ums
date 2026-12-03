Only needed when `BACKUP_RSYNC_TARGET` is set. Put the private key the backup
job uses to reach the second (in-Kingdom) backup server here as `id_ed25519`,
and that server's host key line in `known_hosts`. Both are ignored by git.
