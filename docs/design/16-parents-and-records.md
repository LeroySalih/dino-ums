# Parents, agreement records and who pays (GDPR day 6)

Leroy, Dec 20 2026, from the company-wide GDPR design rules 7, 11 and 25.
Built in migration `032_parent_codes_and_records.sql`, `testbed/ums/src/parents.js`
and `testbed/ums/src/records.js`. Works the same on every installation: none of
it clashes with the Saudi installation, so there is no switch.

## Parents link with a single-use code (rule 11)

**Stopped where the emails to parents are open** (Leroy, Dec 30 2026; `codesStopped()` in `src/parentway.js`): the preview now, live with
the same switch. Nobody can make or use a code there (`410 parent_codes_stopped`), and unused ones do nothing. Links made with one stay.
A server whose emails can't go (no mail server, or no key for encrypted fields) keeps the codes, so there is always one way.
What follows is how codes work until then. The emails: [24-parent-emails.md](24-parent-emails.md).

- A **school admin**, or a **teacher of one of the pupil's classes**, makes a code
  for one pupil: school page, section **Parents** (find the pupil by name or pupil
  ID in a text box, press the key icon), or `POST /v1/persons/{pupil_id}/parent-code`
  from an app. The code (e.g. `DYJN-62J7-YZ88`, 12 characters with no 0/O/1/I/L)
  is shown once. UMS keeps only a hash of it.
- The school gives the code to the parent **through its own channels**. No email
  address is needed for this. Since version 1.1 a school can also type parents' addresses, which are
  separate: [24-parent-emails.md](24-parent-emails.md).
- A code works **once**, for `UMS_PARENT_CODE_DAYS` (default 30) days. Making a
  new code for the same pupil cancels the old one.
- The parent opens `/account/link-child` (or an app calls `POST /v1/me/parent-links`),
  signs in or makes an account, types the code, picks how they are related, ticks
  "I have parental responsibility" and accepts the Terms and Privacy Statement.
  UMS then makes them a person in the school's group, links them to the child
  (`guardianship.confirmed_via = 'school_code'`), and writes a parent acceptance
  record.
- A wrong code is logged (ids only). After 10 wrong codes in an hour an account
  gets `429 too_many_tries`.
- **The school is told** (design rule 11; school data agreement 14.3): within 10 minutes its admins get one
  email saying how many new links there are, with a link to the Parents section. No names. If the
  email can't be sent, it is tried again (`guardianship.school_told_at`, migration 051).
- **Pupil accounts can't link as parents** (`403 adult_account_required`).
- The school's **parent access** setting (GDPR day 3, `school.parent_access`,
  on by default) off: no codes and no new links (`403 parent_access_off`).
- The school sees every link and every open code on its **Parents** section, and
  can remove a link (the parent loses access at once) or cancel a code.
  `GET /v1/schools/{id}/parent-links`, `DELETE /v1/schools/{id}/parent-links/{guardianship_id}`,
  `DELETE /v1/schools/{id}/parent-codes/{code_id}` do the same for apps (school admins).
- Parents see their children under **My children** on `/account`.

Still as before: the admin connector's `link_guardian` (site admin, `confirmed_via =
'site_admin'`; the connector is off on the UK installation), and the guardian
invitation rows the DINO import made from DINO's parent emails on the Saudi
installation. Those rows are never sent; deleting them is Leroy's call.

## Agreement records can't be edited (rule 25)

Three tables are records: `school_agreement`, `legal_acceptance` (teachers' and
parents' Terms and Privacy) and `parent_acceptance` (parent account, child,
relationship, Terms and Privacy versions, "parental responsibility" tick, how the
link was confirmed and which code, time; no IP address since Dec 29 2026).

- A school admin signing the data agreement ticks **"I am authorised to sign for
  the school"**; it is stored in `school_agreement.signer_authorised`
  (`400 authorisation_required` without it, also on `POST /v1/schools/{id}/agreement`,
  which now needs `authorised: true`). Agreements Leroy records from paper leave it empty.
- The database refuses any `UPDATE` except filling in a record's end (`ended_at` and
  why) once, any `DELETE` until **6 years after that end**, and `TRUNCATE`
  (trigger `records_locked`).
- The records have no foreign keys: they outlive the account, person or group they
  name and keep its id as evidence. Deleting an account ends its acceptances;
  deleting a school group ends its agreements; removing or deleting a parent link
  ends that parent's acceptance (triggers, so every code path does it).
- The retention sweep (`src/retention.js`) deletes records whose end is over 6
  years ago (`purgeOldRecords`, `src/records.js`), with one audit row of counts.

## Only adults pay; free or paid pupil sign-up per app (rule 7)

- Trials and checkout (`POST /v1/groups/{id}/trial`, `/checkout`) refuse a pupil's
  account with `403 adult_account_required`: a token with a `pupil` or `home_pupil`
  capacity, or an account that is a pupil anywhere, in a self-signed-up home group
  (GDPR day 7), or marked self-signed-up. `can_manage_billing` is false for them.
- Each app has `pupil_signup`: `free` (default) or `paid` (bought by a parent or the
  school, never by a pupil). Site admin **Apps** page, and the connector's
  `add_app` / `set_app_approval`.
