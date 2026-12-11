# Runbook: the test school "BISAK (Test)"

**What it is.** A school in live UMS with the same shape as BISAK (Senior) and only made-up
people, for trying UMS and the apps (DINO, Materials Shop, Database Practice, Kerf) with
real-looking class lists, and for apps' dev and test environments (docs/ROADMAP.md, V1).
Leroy, Dec 11 2026.

| Copied from the real school | Not copied |
| --- | --- |
| Classes: name, code, subject, year group, year, active/archived, join policy | Any person's name, email, login, password, PIN or year of birth |
| One made-up person for each active staff member and pupil, with the same roles (school admin, teacher, technician, pupil) and year group | Parents and guardianships |
| The same people in the same classes, so class sizes and mixes match | Leavers (people not active in the real school) |
| Apps switched on or off, the classes each app's licence covers | Join codes (each test class gets a new one) |
| Plan (subscription), verification, pilot dates, data agreement version | Who signed the agreement (recorded as "Test school") |

Made-up names come from fixed lists in `testbed/ums/src/testschool.js`; a name that any real
person in UMS has is skipped. Logins are usernames like `bisak-test.ak42` with a random
password and no email. Pupils can also use the school ID form: school `bisak-test`, ID `ak42`.

**Safety.** The school is marked `is_test` (migration 022). The script writes only to a
school marked `is_test` or one it creates, refuses to use a test school as the source, and
reads only ids, roles and class facts from the real school. Its output shows counts only.

## Make it, or bring it back in step

On the UMS server, after `scripts/deploy.sh` has put this code live (migration 022):

```sh
cd /opt/dino-ums/deploy
scripts/backup-now.sh
scripts/test-school.sh dry-run    # counts only, nothing saved, Keycloak untouched
scripts/test-school.sh sync       # type 'sync' to go on
scripts/test-school.sh compare    # "Same shape as the real school: no differences."
```

Run `sync` again whenever BISAK changes (new classes, pupils joining or leaving). Re-runs
keep every existing test login and its password; only new test people get new logins.
Test people whose real counterpart left become 'left' and their login is switched off.
Classes the real school no longer has are archived. Settings, if the defaults don't suit,
go in `deploy/.env`: `TEST_SCHOOL_FROM` (`bisak-s`), `TEST_SCHOOL_NAME` (`BISAK (Test)`),
`TEST_SCHOOL_CODE` (`bisak-test`).

## The logins

`sync` writes the new logins to `deploy/test-school-out/test-school-logins-<time>.csv`
(folder 700, file 600): role, made-up name, username, school ID, password, classes. Only
the first `sync` writes them all; later runs list only new people. Copy the file to your
Mac and keep it somewhere private:

```sh
mkdir -m 700 -p ~/ums-test-school && scp ums:/opt/dino-ums/deploy/test-school-out/<file> ~/ums-test-school/
```

They are made-up people, but the logins still work on live UMS: don't commit them or paste
them into apps' repositories. Give an app's agent only the one or two logins it needs. To
change a test person's password, use the user page in /admin like any other person.

## Removing it

Archive it from the Schools list in /admin (it can be unarchived). It is never deleted by
these scripts.
