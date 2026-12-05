# Terms and Conditions, Privacy Statement and home page

Status: **built, documents are drafts**. A lawyer must review the text before
it is used for real (see "Points for a lawyer" below).

Leroy, Dec 5 2026: teachers and schools agree to one UMS Terms and Conditions
and one Privacy Statement when they join an app. Both are reachable from a new
home page at `ums.mr-salih.org`, and are written in ASD-STE100 Simplified
Technical English.

## Where things are

| What | Where |
|---|---|
| The documents (Markdown + front matter with `title`, `version`, `effective`) | `testbed/ums/legal/terms.md`, `testbed/ums/legal/privacy.md` |
| Pages, renderer, acceptance record | `testbed/ums/src/legal.js` |
| Table | `legal_acceptance` (migration `009_legal.sql`) |
| Home page | `GET /` |
| Documents | `GET /legal/terms`, `GET /legal/privacy` (also `.md` for the source) |
| Versions for apps | `GET /v1/legal` |

## Who agrees, and when

- **New teacher** (`/signup`, `/signup/teacher`): a required tick box
  ("I agree to the Terms and Conditions and I have read the Privacy
  Statement"). The box's value carries the versions shown. They ride on the
  sign-up session through Keycloak and are recorded when the account is made
  (`context = teacher_signup`).
- **School staff invitation** (`/signup/invite/<token>`): one tick box above
  both "Create my account" and "I already have an account". Recorded with
  `context = school_invitation`. `/signup/existing?invite=` now goes back to
  the invitation page so the box cannot be skipped.
- **Existing teachers** (for example migrated DINO staff) and **new versions**:
  `GET /v1/me` returns `legal.needs_acceptance` for accounts that hold a
  non-pupil membership and have not accepted the current versions. The app
  shows the documents and posts `POST /v1/me/legal/accept` with the versions
  (`context = app_prompt`). Apps are not changed yet (no DINO changes).
- **Pupils** do not accept the terms. The teacher or school accepts for that
  use. The class join page links to the Privacy Statement.

Each acceptance writes one row per document and version (repeat yes is a
no-op) and an audit entry `legal.accept`. Change `version` in a document's
front matter whenever its meaning changes.

## Writing rules (ASD-STE100)

Short sentences (procedural 20 words or fewer, descriptive 25 or fewer), one
instruction or fact per sentence, active voice, "must" / "can" / "do not",
no "-ing" nouns, one word for one meaning (for example always "delete", never
"erase" or "remove" for data). The Paddle Merchant of Record paragraph is kept
word for word because Paddle asks for it; the terms say so. The text was
checked for sentence length with a script, not with an STE dictionary checker.

## What the documents describe

The agreed Dec 5 design: unverified and verified teachers, the four pupil
routes (guest, "Unverified teacher - game", "Unverified teacher - work", verified
school), logged teacher resets of pupil passwords, auto-delete of unused
unverified classes, the 12-month read-only period after a school licence ends
(replacing the 90-day rule), and the processors Resend and Paddle outside the
Kingdom. **Much of this is not built yet.** Do not publish the documents as
final until the code matches them, in particular:

- "Unverified teacher - work" (Kerf, db-sim) now keeps NOTHING on the server
  or in the browser and pupils get no account (Leroy, Dec 5 04:00): pupils
  open and download files. The join page still makes pupil accounts with
  names, so it must change before the documents go live;
- how a pupil gives a handed-in file to the teacher is not decided;
- teacher status (verified/unverified), the auto-delete sweep, the pupil
  notice after a password reset, licence-lapse retention and export links
  are not built.

## Points for a lawyer

- Legal entity name and address; effective date.
- Controller or processor, per route (verified school vs unverified teacher).
- PDPL guardian consent for minors, and who must obtain it.
- PDPL rules for transfers outside the Kingdom (Resend, Paddle). SDAIA
  published draft amendments to the Implementing Regulations in Oct 2026.
- Breach notification time limits; whether registration with SDAIA is needed.
- Liability cap, governing courts, consumer law for buyers in other countries.
- Retention periods: audit log, closed teacher accounts, off-site backups,
  reply time for requests. (Unused "Unverified teacher - work" classes: 12 months, Leroy Dec 5.)
- Name of the server company (processor in the Kingdom).
