# Open questions for Leroy

Each has a proposal so work can carry on while it is open.

1. **Class transfer when a pupil is also in a class that stays behind.** The
   person row cannot be in two groups. Proposal: create a new person in the
   target school's group and send apps a `person_map` so they re-key that
   class's history. Simpler alternative: refuse the transfer for such pupils
   and ask the teacher to move all their classes or none.
2. **Pupil PIN login needs a small Keycloak extension** (a `pin` credential
   and authenticator). Proposal: a one-week spike before committing. Fallback:
   a teacher-issued two-word password under the normal realm password policy
   (the policy would then have to allow short passwords for everyone).
3. **Where an approved school lives.** When a solo teacher's school
   application is approved, is the new school a new group (they become its
   first school_admin, then move classes across), or does their solo group
   become the school's group? Proposal: a new group, so the school is not
   tied to one teacher's account, then the normal class transfer.
4. **How long to keep the audit log.** Proposal: 3 years, with names and
   emails removed from entries about deleted persons.
5. **DINO's existing inactive accounts.** DINO keeps leavers' marks forever.
   Under the 90-day rule they would be deleted 90 days after cut-over.
   Proposal: import them as `left`, show you the count, and start their 90
   days only when you confirm.
6. **DINO with more than one school.** UMS supports many groups from day one,
   but DINO's own content (units, lessons, curricula) has no group. Do you
   want a second school on DINO soon after launch? If so, DINO needs a
   `group_id` on its content tables as a separate piece of work.
7. **Subscriptions per app or per group.** One subscription per group (as
   agreed) means "DINO paid + Kerf free" needs its own plan. Proposal: one
   subscription per (group, app) instead. Same tables, one extra column and a
   different uniqueness rule.
8. **Parent invitations from DINO's `father_email`/`mother_email`.** Import
   them as unsent invitations. Send at cut-over, later, or never?
9. **Hosting.** Which KSA host (e.g. a Saudi cloud region or a local
   provider)? This decides managed PostgreSQL, backups and where Keycloak runs.
