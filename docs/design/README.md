# DINO-UMS design

Draft for review. Each file is short enough to read on its own.

Integrating an app? Use [../integration/README.md](../integration/README.md) instead: it is
checked against the current code, and wins where these design notes are older.

Plans for the future: [../ROADMAP.md](../ROADMAP.md).

| File | What it covers |
|---|---|
| [01-data-model.md](01-data-model.md) | Tables, keys and constraints (PostgreSQL) |
| [02-auth-and-tokens.md](02-auth-and-tokens.md) | Keycloak, sign-in methods, group context, the token apps receive, permissions by capacity |
| [03-api.md](03-api.md) | REST endpoints, webhooks to apps, app-to-UMS calls |
| [04-migration-from-dino.md](04-migration-from-dino.md) | How DINO's tables map across, and the cut-over in phases |
| [05-app-fit-kerf.md](05-app-fit-kerf.md) | Check that the design fits a second app (Kerf Sabre) |
| [06-open-questions.md](06-open-questions.md) | Decisions still needed from Leroy |
| [07-billing.md](07-billing.md) | Plans, 7-day trials in UMS, paid plans through Paddle |
| [08-sign-up.md](08-sign-up.md) | Central sign-up: teachers by email, pupils by class link or code, app access, staff invitations (built) |
| [09-legal.md](09-legal.md) | Home page, Terms and Conditions, Privacy Statement (ASD-STE100), and the record of who agreed to which version (draft text) |
| [10-school-agreements.md](10-school-agreements.md) | School data agreements (placeholder text), data states (none, active, read-only, expired), the school verification email check, approved apps per school, school admin pages |
| [11-archive-school.md](11-archive-school.md) | Archiving a school from the site admin Schools list: what stops, who keeps access, unarchive, and how it sits with memberships and the data agreement's retention |
| [12-access-rules.md](12-access-rules.md) | Pupil data access rules: field groups, rules per school, app scopes, `restricted`, the off/shadow/on switch (stage 1 built; new schools start on) |
| [13-installations.md](13-installations.md) | One UMS per country: the per-installation switches for GDPR rules that clash (self sign-up and its age, parent home accounts, school pick-list, admin connector, region checks) |
| [14-school-settings.md](14-school-settings.md) | School settings with private defaults (leaderboards, rankings, sharing, parent access and averages, anonymised and identifiable use) and each school's breach contact (GDPR day 3) |
| [15-self-sign-up.md](15-self-sign-up.md) | Pupil self sign-up with a minimum age, home accounts with no school, and the optional school pick-list (only where the installation switches them on) |
| [18-gdpr-sign-up.md](18-gdpr-sign-up.md) | Every sign-up route against the company GDPR plan: class joins with username and password only, recorded age check, parent accounts and children's home accounts, first school sign-up with the data agreement |
| [16-parents-and-records.md](16-parents-and-records.md) | GDPR day 6: parents link with a single-use code from the school, agreement records that can't be edited (kept 6 years after they end), only adults pay, free or paid pupil sign-up per app |
| [17-retention-and-rights.md](17-retention-and-rights.md) | Every retention period as a job (preview by default), the apps' archived and removed feed, one person's rights requests and Report a concern |
| [20-exports-and-alerts.md](20-exports-and-alerts.md) | Bulk exports as emailed single-use links with an authenticator app code, school admins told of every download; warning signs flagged in the audit log, instant alerts and the heartbeat (GDPR day 4) |
| [21-sign-up-wizard.md](21-sign-up-wizard.md) | The sign-up wizard for Pupil and Pupil + Parent: steps, what is kept while it runs, and a parent ending their permission |
| [22-teacher-without-a-school.md](22-teacher-without-a-school.md) | A teacher's own class of made-up names and PINs, with no school: agreement, sign-in, PDF, deletion after 90 days |
| [23-staff-and-classes.md](23-staff-and-classes.md) | A school admin's pages: invite, edit and archive teachers and staff; make, edit and archive classes |
| [24-parent-emails.md](24-parent-emails.md) | Mother's and father's addresses typed by class: encrypted, red until confirmed; what ends when one changes; the verify email (switched off); one person per email |
| [19-security-basics.md](19-security-basics.md) | Pwned Passwords check, canary keys and logins, site admin sign-in with a one-time code on a separate admin login, Dependabot |

## Vocabulary

DINO and UMS both say "group", and they mean different things. In these docs:

| Word | Meaning |
|---|---|
| **Account** | One human's login. Lives in Keycloak (credentials) with a mirror row in UMS. Global. |
| **Group** | The tenant. A trust, a single school, a solo teacher, or a self-signed-up pupil. Billing and entitlements attach here. |
| **School** | A school inside a group. A standalone school is a group with one school. |
| **Class** | A teaching group inside a school. **DINO calls these "groups"** (`groups.group_id`, e.g. `25-7A-DT`). |
| **Person** | One account inside one group. Apps key all their data on `person_id`. |
| **Membership** | A person's role at a school (teacher, pupil, school admin, year leader, technician, librarian), with a status. |
| **Guardianship** | A link from a parent's person to a pupil's person in the same group. |
| **Capacity** | The single role a person is acting in for one request, e.g. "teacher of class X" or "guardian of pupil Y". |

## Agreed decisions this design rests on

- **Schools only (Leroy, Dec 5, 2026, supersedes the solo-teacher and
  self-signed-up pupil points below):** UMS keeps no personal data outside
  schools. Every app either handles zero personal data or works under a
  school's data agreement (`app.data_mode`). Staff accounts come only from a
  verified school; pupils only join verified schools' classes; only schools
  are billed. See 08-sign-up.md and 07-billing.md.

- Tenant = group → school → class. A standalone school is a group of one; a
  solo teacher is a group of one; a self-signed-up pupil gets a personal group.
- Account → person (one per account per group) → memberships and
  guardianships. One human can be a teacher at two schools and a parent.
- Permissions are evaluated per capacity and never merged. The audit log
  records the capacity used. No special case for a teacher who is a guardian of
  a pupil in their own class.
- A token carries one group. The user picks a group after signing in when they
  have more than one.
- Parents are scoped to a group. Pupils move between schools inside a group;
  leaving the group means a data export.
- Sign-in: mr-salih.org accounts or email now; Microsoft and Google later.
  Pupils: email (older pupils, self-signup) or a teacher-made username and PIN.
- Pupil self-signup has a per-country age gate (consent age, consent method).
- Teacher joining an existing school waits for admin approval or an invite.
  New schools need a website and an email on the school's domain, and Leroy
  approves them by hand. Likely duplicates are suggested before creation.
- Solo teacher joining a school: the teacher picks which classes move, the
  school admin accepts, pupil history is kept.
- Self-signup pupil joining a teacher's class: a new person in the class's
  group; old history stays in their personal group.
- Retention: 90 days with export after a pupil leaves or a group cancels, then
  permanent deletion. The audit log is kept longer.
- Free tier with no expiry; paid tiers unlock more.
- DINO only at launch; the API stays app-agnostic.
- Activity history is summary events (logins, starts, completions, scores);
  detail stays in the app. Teachers see their classes; parents see their own
  child.
- English first; everything i18n-ready for Arabic and right-to-left.
