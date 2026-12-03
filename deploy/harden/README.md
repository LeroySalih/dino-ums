# Hardening a new VPS

`harden.sh` sets up a fresh Ubuntu 22.04, 24.04 or 26.04 server before UMS goes on
it. It is safe to run again: each step checks what is already there.

| What | How |
|---|---|
| Admin user | A non-root user in `sudo` and `docker`, with your SSH key. Sudo asks for its password; SSH never does. |
| SSH | Port 223, keys only, no root login, only the admin user may log in (phase 2). |
| Firewall | ufw: deny incoming except SSH, 80 and 443 (TCP, plus UDP 443 for HTTP/3). |
| fail2ban | Bans an IP for 1 hour after 5 failed SSH logins in 10 minutes. |
| Updates | Ubuntu security updates install every day by themselves. |
| Time | NTP on. |
| Swap | A 2 GB swap file if the server has under 4 GB RAM and no swap. |
| Docker | Docker Engine and the Compose plugin from Docker's own repository, logs capped at 5 x 20 MB per container. |

It runs in two phases, so that a mistake cannot lock you out: phase 2 (turn
off passwords and move SSH) refuses to run until the logs show the admin user
has logged in with a key.

## Steps

Keep your first SSH session open until the end. It stays connected through
every change, and you can undo anything from it.

1. **Your key.** On your own computer, find your public key: `ls ~/.ssh/*.pub`
   (for example `~/.ssh/id_ed25519.pub`). If you have none: `ssh-keygen -t ed25519`.
2. **Provider firewall.** If your hosting provider has a firewall or security
   group in its control panel, allow TCP 22 and 223, 80, and TCP+UDP 443.
3. **Get the code** (logged in as root, or the provider's default user with
   `sudo`):

   ```sh
   sudo apt-get update && sudo apt-get install -y git
   sudo git clone https://github.com/LeroySalih/dino-ums.git /opt/dino-ums
   ```

4. **Phase 1.** Pick your user name (here `leroy`):

   ```sh
   sudo /opt/dino-ums/deploy/harden/harden.sh leroy
   ```

   It asks you to set the user's password (for sudo). Keys you already use to
   reach this server are copied to the new user. To add a different one, either
   run phase 1 with `SSH_PUBKEY="ssh-ed25519 AAAA..."` in front, or from your
   computer: `ssh-copy-id -i ~/.ssh/id_ed25519.pub leroy@<server>`.

5. **Test the key.** From your computer, in a new terminal:

   ```sh
   ssh -i ~/.ssh/id_ed25519 leroy@<server>
   ```

6. **Phase 2**, in that new session:

   ```sh
   sudo /opt/dino-ums/deploy/harden/harden.sh leroy --lock-ssh
   ```

7. **Test port 223** from a third terminal, before closing anything:

   ```sh
   ssh -p 223 leroy@<server>     # works
   ssh -p 223 root@<server>      # refused
   ```

8. **Close port 22**: `sudo ufw delete allow 22/tcp`, and close it in the
   provider's firewall too.

On your computer, add this to `~/.ssh/config` so that `ssh ums` is enough:

```
Host ums
  HostName <server IP>
  Port 223
  User leroy
  IdentityFile ~/.ssh/id_ed25519
```

Then log out and in again (so the `docker` group applies) and carry on with
[step 2 of the deploy guide](../README.md#2-first-time-setup). The repo in
`/opt/dino-ums` already belongs to your user, so skip the `git clone` there.

## If something goes wrong

- **New login on 223 fails.** In the session you kept open:
  `sudo rm /etc/ssh/sshd_config.d/00-hardening.conf && sudo systemctl daemon-reload && sudo systemctl restart ssh.socket ssh`.
  SSH is back on port 22 with the old rules.
- **Locked out completely.** Use your provider's web console (it logs in
  without SSH) and do the same.
- **Banned by fail2ban.** Wait an hour, or from the console:
  `sudo fail2ban-client set sshd unbanip <your IP>`.

## Things to know

- **Docker and ufw.** Docker writes its own firewall rules, so any port
  published in `docker-compose.yml` is open to the internet whatever ufw says.
  Only `caddy` publishes ports (80 and 443). Never add `ports:` to another
  service; if you must, bind it to `127.0.0.1:`.
- **The `docker` group is as powerful as root.** Only the admin user is in it.
- **Reboots.** Updates install by themselves, but kernel updates need a reboot.
  When you log in and see "System restart required", run `sudo reboot` at a
  quiet time. Every UMS service starts again on its own.
- **Another SSH port.** `SSH_PORT=2222 sudo -E ...harden.sh leroy` (both
  phases).
- **Existing `/etc/docker/daemon.json`** is left alone. Add
  `"log-opts": { "max-size": "20m", "max-file": "5" }` to it by hand.

## Auditing the server

`audit.sh` checks the server from the inside, read-only, and prints PASS,
WARN, FAIL or INFO for each point, then a summary. It exits with 1 if
anything FAILs.

```sh
sudo /opt/dino-ums/deploy/harden/audit.sh
sudo /opt/dino-ums/deploy/harden/audit.sh --lynis   # also Lynis, if installed
```

| Area | What it looks at |
|---|---|
| System | Pending reboot, automatic security updates on and recent, security updates waiting, NTP, AppArmor. |
| SSH | Effective `sshd -T` settings: port, no root, no passwords, AllowUsers, X11, MaxAuthTries. |
| Users | Extra UID 0 accounts, empty passwords, root password locked, who is in `sudo` and `docker`, NOPASSWD sudo, every `authorized_keys` (fingerprints, weak keys, permissions). |
| Firewall | ufw on, deny by default, only SSH/80/443 open, port 22 closed; fail2ban running and watching the SSH port. |
| Open ports | Anything listening on a public address other than SSH, 80, 443. |
| Docker | API not on TCP, socket permissions, log limits, ports published past ufw (only caddy 80/443 should be), privileged or host-network containers, Docker socket mounts, health. |
| Secrets and backups | `.env` is 600 with no placeholders, Keycloak console closed, backup public key set, no backup private key anywhere on the server, no unencrypted backup files, newest backup under 26 hours old, backup folder root-only, second copy. |
| Data at rest | Whether the disk is encrypted (LUKS), swap, disk use, world-writable files. |
| Kernel | A few sysctl hardening settings. |

Settings: `SSH_PORT` (default 223) and `ADMIN_USER` (default: the user
running sudo).

What to expect on this VPS: the disk is almost certainly **not** encrypted
(WARN). Most VPS providers don't offer it, and full-disk encryption would need
someone to type a passphrase after every reboot. Backups are encrypted, and the
database is only reachable inside Docker. Ask the provider whether their
storage is encrypted at rest and note the answer. A few kernel settings may
WARN; they are minor.

[Lynis](https://cisofy.com/lynis/) is a well-known read-only scanner with many
more checks: `sudo apt install lynis`, then run the audit with `--lynis`. It
writes its report to `/var/log/lynis-report.dat`.
