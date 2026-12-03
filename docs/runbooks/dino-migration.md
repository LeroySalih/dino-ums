# Runbook: moving DINO's pupils and classes into UMS

This covers phases 1 and 2 of `docs/design/04-migration-from-dino.md`: copy
DINO's people, roles and classes into the live UMS, then keep checking that
the two match. **DINO is not changed and keeps signing people in.** Nobody
notices anything until the later cut-over, which needs changes to DINO and
waits until Leroy says DINO is ready.

You run every command yourself, on the UMS server. Pupil data goes from the
KSA backup server straight to the UMS server and nowhere else. Everything the
scripts print is safe to share: counts, ids, and people as first name plus
family initial. Never paste a PIN card, an email address or a full name into
a chat with Claude.

## What moves, and what does not

| From DINO | Into UMS |
|---|---|
| The school | one verified school (its own group) on the paid `school` plan |
| `profiles` | an account (Keycloak login) and a person whose id **is** the DINO `user_id` |
| Passwords (bcrypt) | copied as they are, so everyone keeps their DINO password. Keycloak re-hashes on first sign-in. Accounts flagged `must_change_password`, or sharing a hash with another account (a default or bulk-reset password), must change it at first Keycloak sign-in |
| No email (if any) | a PIN login: username `<school code>.<pupil code>`, a new 6-digit PIN, and a PIN card (below) |
| Roles | memberships: teacher, technician, school_admin; pupil only when the person has no staff role |
| `groups` | classes (`code` = DINO's `group_id`), archived if inactive |
| `group_membership`, timetable | class places (pupil or teacher) |
| `active = false` (leavers, merged-away accounts) | left out, see "Leavers" below |
| `father_email`, `mother_email` | guardian invitations, **not sent** (nothing emails anyone) |
| `pupil_sign_in_history` | login activity events |

Nothing else leaves DINO: no marks, work, files, lessons or feedback.

**How the data travels.** DINO's server already pushes an encrypted dump of
its database to the KSA backup server every hour
(`~/prod-mirror/backups/hourly/postgres_dino_hourly.dump.gz.gpg` on
149.104.105.55). `scripts/dino-snapshot.sh` copies that file to the UMS
server over your SSH agent, decrypts it in a private temp folder (you type
DINO's `BACKUP_PASSPHRASE`; it is never saved), loads **only the six roster
tables** into a separate database `dino_snapshot`, and deletes the dump. UMS
reads that snapshot read-only. `dino_snapshot` is not in UMS's backups, and
you drop it when you are done.

## One-time setup

1. On the UMS server, update and rebuild UMS (the import changes are in the
   image):

   ```sh
   cd /opt/dino-ums && git pull
   cd deploy && docker compose build ums && docker compose up -d ums
   ```

2. Add the import settings to `deploy/.env` (see `.env.example`, "DINO
   import"):

   ```sh
   IMPORT_SCHOOL_NAME=<the school's full name>
   IMPORT_SCHOOL_CODE=<short code, lower case, e.g. the school's initials>
   IMPORT_SCHOOL_DOMAIN=<the school's email domain>
   IMPORT_COUNTRY=SA
   IMPORT_PLATFORM_ADMIN_EMAILS=<your DINO login email>
   ```

   The school code is permanent in practice: it prefixes PIN pupils'
   usernames, and re-runs find the school by it.
3. Check `gpg` is there: `gpg --version` (else `sudo apt install gnupg`).
4. Have DINO's `BACKUP_PASSPHRASE` to hand (from DINO's server `.env`).

## Each run

### 1. Take a snapshot of DINO

From your Mac, connect **with agent forwarding** so the UMS server can use
your key to fetch from the backup server, without a key being stored there:

```sh
ssh -A ums
cd /opt/dino-ums/deploy
scripts/dino-snapshot.sh
```

It prints the backup's time and a row count per table. The data is at most an
hour old. For a fresher copy, press *Back up now and send to dev server* on
DINO's `/admin/backups` first, then copy that timestamped dump
(`~/prod-mirror/backups/postgres_dino_<ts>.dump.gz.gpg`) to the UMS server
and run `scripts/dino-snapshot.sh <that file>`.

### 2. Dry run

```sh
scripts/dino-import.sh dry-run
```

Everything happens in one transaction that is then rolled back, and Keycloak
is not touched. Check:

- `read DINO:` numbers match what you expect (people, classes, places).
- Each `!` warning. Typical ones: someone timetabled who is not a teacher,
  staff with no email (they would get a PIN login), class places for unknown
  profiles.
- `... would get a PIN login`: pupils with no email. Usually 0.
- `shared_password_hash_must_change`: accounts that will be made to choose a
  new password at their first Keycloak sign-in.
- `staff_pupil_role_dropped`: staff who also had the pupil role.

Counts and warnings are fine to paste to Claude.

### 3. Back up UMS

```sh
scripts/backup-now.sh
scripts/restore.sh          # lists backups: note the newest timestamp
```

### 4. Import

```sh
scripts/dino-import.sh import
```

It asks you to type `import`. If anything fails part-way, the whole run is
rolled back and the Keycloak logins it had made are removed again, so you can
fix the cause and run it again.

### 5. Check

```sh
scripts/dino-import.sh compare
```

Expect `No differences.` Each difference names a person by id + first name +
initial, or a class by code. In Claude, the DINO UMS admin connector's
`migration_status` and `ums_overview` show the import runs and totals.

Then sign in once as yourself at
`https://auth.mr-salih.org/realms/mrsalih/account` with your DINO password,
to prove the copied passwords work in production.

### 6. Clean up

```sh
scripts/dino-snapshot.sh --drop
```

This keeps the roster copy off the UMS disk between runs.

## PIN cards (pupils with no email)

Only if step 4 printed `PIN cards: import-out/pupil-pin-cards-<time>.csv`.
The file holds full names, usernames and PINs. It is in
`deploy/import-out/` (folder mode 700, file mode 600, owned by you, ignored
by git, not in UMS backups). A PIN is set only when a login is first made;
re-runs never change it or write a new card for that pupil.

To print them:

1. Copy the file to a folder on your Mac that **does not sync to iCloud**
   (not Desktop or Documents if iCloud Drive syncs them), for example
   `mkdir -m 700 ~/ums-pins && scp ums:/opt/dino-ums/deploy/import-out/<file> ~/ums-pins/`.
2. Print it (or mail-merge it into cards) and hand them out.
3. Delete both copies: `rm ~/ums-pins/<file>` on the Mac, and on the server
   `shred -u import-out/<file>`.

Never email, AirDrop, upload to Drive or a chat, or paste the file anywhere.
A lost card is fixed by setting a new PIN through UMS (`POST
/v1/persons/{id}/pin`, which a class teacher can call; there is no admin
screen for it yet), not by keeping the file.

## Re-runs until cut-over

Repeat steps 1 to 6 whenever you like (weekly is plenty) and always just
before cut-over. Re-runs match on DINO's ids, so they are safe:

- new people and classes are added; changed names, emails, roles and class
  lists are updated;
- people who left in DINO since an earlier run become `left`, their logins are disabled and their class places end;
- passwords and PINs set by an earlier run are **not** changed. So a DINO
  password changed after the first import is not in Keycloak yet. This only
  matters at sign-in cut-over, which will add a final password refresh step;
- a profile deleted outright in DINO stays in UMS and `compare` lists it as
  `person in UMS only`.

## Rollback

| What happened | What to do |
|---|---|
| Dry run, or a failed import | Nothing: nothing was saved, new Keycloak logins were removed |
| A finished import you want undone | `scripts/restore.sh <timestamp from step 3>`, then `scripts/dino-snapshot.sh --drop`. It replaces Keycloak and UMS with the backup, so anything else changed in UMS since then is lost too |
| Anything at all | DINO is untouched and still the source of truth. Until cut-over, the UMS copy can be thrown away and redone |

## Leavers

Decided Dec 3, 2026: DINO's inactive accounts (leavers and merged-away
duplicates) are **left out**. Their history stays in DINO with no UMS person
behind it. The dry run shows how many as `leavers_skipped`.

Someone who is already in UMS and later leaves DINO is still handled: the
next re-run marks them `left`, disables their login and ends their class
places. UMS deletes nobody yet (there is no deletion job; the 90-day rule is
for later). To bring the inactive accounts in after all, as `left`, add
`--leavers=import` to `dry-run`, `import` and `compare`.

## Not in this runbook: cut-over

Moving sign-in to Keycloak (phase 3) and rosters to UMS (phase 4) needs
changes to DINO, which wait until you say DINO is ready. At that point:
a last snapshot, import and clean `compare`; a password refresh for anyone
who changed their DINO password since their first import; then DINO's OIDC
switch. The parent invitations stay unsent until you decide when to send them
(open question 8).
