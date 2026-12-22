# Road map

Where UMS is going. This page lists features and plans for the future. It is not a
promise: only Version 1 is the current goal. Everything after it is an **idea** until
Leroy decides to build it.

Last updated: 21-12-2026.

## Version 1 (current goal)

Version 1 is the basic roster that apps share, and safe access to pupil information.

**Basic school, class, teacher and pupil information**

- Schools (inside a group), verified by hand by the site admin.
- Classes in a school, with a join link and join code.
- Staff in a school: school admin, teacher, year leader, technician, librarian.
- Pupils in classes: they join by class link or code (the teacher approves each join),
  or the teacher makes pupil cards (username and PIN).
- One sign-in for every app: the school account (Keycloak), and a context token that
  tells the app the person, school and role.
- The school chooses which apps it uses and which classes each app's licence covers.

**Access to semi-anonymous pupil information**

- Apps key all their data on the UMS `person_id`, not on names.
- Admin and AI-facing outputs (the Claude connector, support screens) show people only
  as **id + first name + family initial** ("Sara A."). Never full names or emails.
- Full names are for staff screens of the same school only. Apps never store or log them.
- Logs carry ids and error codes only.
- **Built (Dec 2026):** each school's own rules for who sees and changes each pupil detail, additional
  fields a school adds, and row level security underneath. See [design/12-access-rules.md](design/12-access-rules.md).

**A test school for development and testing**

- **Built (Dec 2026):** the test school "BISAK (Test)" in live UMS, with BISAK's shape
  and made-up people only, for apps' dev and test environments. See
  [runbooks/test-school.md](runbooks/test-school.md) and
  [integration/07-testing.md](integration/07-testing.md).

**Backups you can see and test**

- See the backup system's state, for example in the site admin pages: the last backup,
  the off-site copy, and any failures. Today backups run and are copied off-site, but
  their state is only visible on the server. Not built yet.
- Test the backups and keep a record of each test. Today `scripts/verify-backup.sh`
  restores a backup into scratch databases, but someone must run it by hand (once a
  month, [deploy/README.md](../deploy/README.md)) and the result is not recorded.
  Not built yet.

**Settings in the database**

- Only the information needed to start the system (with its secrets) stays in the
  server's `.env` file. All other settings, for example the backup schedule, retention
  and destinations, are kept in the database. Not built yet.

The rules for apps are in [integration/06-rules.md](integration/06-rules.md).

## Later versions (ideas)

None of these is decided or scheduled. They come from the design notes and earlier
discussions, and are listed so they are not lost.

| Idea | Where it is recorded |
|---|---|
| Arabic and right-to-left pages (English first; keep text i18n-ready) | [design/README.md](design/README.md) |
| Microsoft and Google sign-in, matched to schools by domain | [design/02-auth-and-tokens.md](design/02-auth-and-tokens.md), [design/08-sign-up.md](design/08-sign-up.md) |
| The real school data agreement (DPA) text, replacing the placeholder | [design/10-school-agreements.md](design/10-school-agreements.md) |
| Live Paddle billing (sandbox works today): real plan features, set-up on the live account | [design/07-billing.md](design/07-billing.md) |
| DINO cut-over: DINO signs in with Keycloak, then reads rosters from UMS (phases 3 to 5) | [design/04-migration-from-dino.md](design/04-migration-from-dino.md) |
| Other apps fully on UMS (Kerf, Database Practice, Materials Shop) | [integration/README.md](integration/README.md) |
| School self-registration (today the site admin creates schools) | [design/08-sign-up.md](design/08-sign-up.md) |
| Teachers asking to join a school without an invitation | [design/08-sign-up.md](design/08-sign-up.md) |
| Rotating a leaked join code | [design/08-sign-up.md](design/08-sign-up.md) |
| "No personal data" modes in apps (random game names, file-only work) | [design/09-legal.md](design/09-legal.md) |
| Saudi PDPL work: guardian consent, SDAIA registration, transfers abroad | [design/09-legal.md](design/09-legal.md) |

Open questions that affect these ideas are in
[design/06-open-questions.md](design/06-open-questions.md).

## Changing this page

Add an idea to the table with a link to where it is recorded. Move an idea into a
version only when Leroy decides to build it.
