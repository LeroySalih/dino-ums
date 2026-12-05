# Terms and Conditions, Privacy Statement and home page

Status: **built, documents are drafts** (version 2026-12-05-draft-2, schools only). A lawyer must review the text before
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

Since Dec 5 (PR 24, schools only) there is no public teacher sign-up, so:

- **School staff invitation** (`/signup/invite/<token>`): one required tick
  box ("I agree to the Terms and Conditions and I have read the Privacy
  Statement") above both "Create my account" and "I already have an account".
  The box's value carries the versions shown. They ride on the sign-up session
  through Keycloak and are recorded once the account exists
  (`context = school_invitation`). `/signup/existing?invite=` goes back to the
  invitation page so the box cannot be skipped.
- **Existing staff** (for example migrated DINO staff) and **new versions**:
  `GET /v1/me` returns `legal.needs_acceptance` for accounts that hold a
  non-pupil membership and have not accepted the current versions. The app
  shows the documents and posts `POST /v1/me/legal/accept` with the versions
  (`context = app_prompt`). Apps are not changed yet (no DINO changes).
- **Pupils** do not accept the terms; the school does, for them. The class
  join page links to the Privacy Statement.
- **Schools** also sign a separate data agreement (school = controller,
  mr-salih.org = processor). Not written yet.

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

Leroy's rule (Dec 5): every app either handles **no personal data** (no UMS:
guest files, games with random player names such as red-wood-fox, file-only
work in Kerf/db-sim with nothing kept on the server or in the browser) or works
**under a school agreement** (verified school, data agreement, approved-apps
list). No unverified or solo teachers; school licences only, no teacher plans.
After a school's DATA AGREEMENT ends (any plan, also free; Leroy Dec 5 05:17): 12 months read-only and exportable, then deleted. A paid plan ending alone only drops the school to the free plan.

Not built yet, so the documents must not go live until it is:

- the school data agreement and the approved-apps list;
- the "no personal data" modes in the apps (random game names, file-only work);
- how a pupil gives a handed-in file to the teacher (not decided);
- the pupil notice after a teacher resets a password; licence-lapse retention
  and export links.

## Points for a lawyer

- Legal entity name and address; effective date.
- Controller or processor: school = controller under the data agreement; is mr-salih.org also a controller for payment records and security logs?
- PDPL guardian consent for minors, and who must obtain it.
- PDPL rules for transfers outside the Kingdom (Resend, Paddle). SDAIA
  published draft amendments to the Implementing Regulations in Oct 2026.
- Breach notification time limits; whether registration with SDAIA is needed.
- Liability cap, governing courts, consumer law for buyers in other countries.
- Retention periods: audit log, closed teacher accounts, off-site backups,
  reply time for requests.
- Name of the server company (processor in the Kingdom).
