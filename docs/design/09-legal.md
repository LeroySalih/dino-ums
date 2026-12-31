# Terms and Conditions, Privacy Statement and home page

Status: **built**. The Saudi documents are drafts (version 2026-12-05-draft-2, schools only); the UK has its own (terms 2026-12-27-uk-1, privacy 2026-12-28-uk-2), whose terms a solicitor has not checked yet. A lawyer must review the text before
it is used for real (see "Points for a lawyer" below).

Leroy, Dec 5 2026: teachers and schools agree to one UMS Terms and Conditions
and one Privacy Statement when they join an app. Both are reachable from a new
home page at `ums.mr-salih.org`, and are written in ASD-STE100 Simplified
Technical English.

## Where things are

| What | Where |
|---|---|
| The documents (Markdown + front matter with `title`, `version`, `effective`) | `testbed/ums/legal/<installation>/terms.md` and `privacy.md`, where the installation is `sa` or `uk` |
| Pages, renderer, acceptance record | `testbed/ums/src/legal.js` |
| Table | `legal_acceptance` (migration `009_legal.sql`) |
| Home page | `GET /` |
| Documents | `GET /legal/terms`, `GET /legal/privacy` (also `.md` for the source) |
| Versions for apps | `GET /v1/legal` |

## One set per installation (Dec 27 2026)

`UMS_INSTALLATION` picks the folder: `legal/sa/` or `legal/uk/`. Each needs every file in
`LEGAL_FILES` (`src/legal.js`). UMS doesn't start when one is missing, and never shows one country's
text for another's. The UK's terms, privacy statement and pupil notices came word for word from
the UK legal text Leroy sent on Dec 27 2026: don't reword them here. The UK also has its own home page (`ukHomePage`),
which names each way to sign up only while it is switched on, and gives `UMS_PRIVACY_EMAIL` as the contact.

**Drafts.** `legal/drafts/uk/` holds UK texts still being agreed (since Dec 30 2026: the words about parents' email
addresses). A preview shows them at `/legal/drafts`, beside the texts in force and never in their place. No other server
shows them, and nobody can accept one. The final version goes into `legal/uk/` with its own number; then delete the draft.

The rest of this page describes the Saudi documents, unless it says otherwise.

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
- **Parents, and pupils who signed up alone** (Leroy, Dec 27 2026) tick the box when they sign up. When
  either document has a new version, their next sign-in to UMS goes to `/account/terms` first
  (`homeTermsDue`; `context = new_version`), and My account waits for it. The older acceptance stays on
  record. They can also download their data, close the account or sign out there. A child a parent set up is never asked:
  the parent agreed for them. `GET /v1/me` shows `needs_acceptance` for them too, because someone who
  signs in straight to an app doesn't pass through UMS's pages: the app shows it, or sends them to
  `/account/terms?app=<code>&return_to=<url>`.
- **School pupils** do not accept the terms; the school does, for them. The class
  join page links to the Privacy Statement.
- **Schools** also sign a separate data agreement (school = controller,
  mr-salih.org = processor). Not written yet.

Each acceptance writes one row per document and version (repeat yes is a
no-op) and an audit entry `legal.accept`. Change `version` in a document's
front matter whenever its meaning changes.

## Pupil privacy notice (GDPR day 8, Dec 20 2026)

GDPR design rules 1 and 20: pupils get their own notice in simple, child-friendly words (not
STE), in two versions, as a page in the app and a one-page illustrated sheet with the same text.
One notice covers every app, with a short box per app.

| What | Where |
|---|---|
| Text | `testbed/ums/legal/<installation>/pupils-ks2.md`, `pupils-ks3-5.md`; app boxes `pupils-apps.md` |
| Code | `testbed/ums/src/pupilnotice.js` |
| Pages | `/legal/pupils` (pick a version), `/legal/pupils/<ks2 or ks3-5>`, `.../sheet` (one A4 page when printed), `.md` |
| First sign-in screen | `/pupil-notice/<token>?return_to=` (`pupil_notice.show_url`, straight from an app with no second sign-in, Dec 29 2026) and `/account/pupil-notice` (signed in to UMS); `pupil_notice` in `POST /v1/context` and `GET /v1/me` for apps |
| Record | table `pupil_notice_seen` (migration 038): key stage, version, whether a parent could see progress, time, app; audit `pupil_notice.seen`; in the pupil's own export |
| Links | home page card, page header and footer, class join page and "You're in" page, Keycloak sign-in and pupil card pages |

- **Which version:** the pupil's year group (membership), else their classes' highest year
  group: Year 7 and up get KS3 to KS5, otherwise KS2 (also when no year is known, as the simpler text).
- **When it shows:** first sign-in, then again when either file's `version` changes, or when a
  parent or carer starts or stops being able to see the pupil's progress (an active
  guardianship with `can_view_progress`, at a school whose parent access setting is on, see
  `parent_access_allowed`). The first screen says which, in words (`parent_text`).
- **Installation:** `{{region}}` and `{{regulator}}` come from `UMS_DATA_REGION` (Saudi
  Arabia and SDAIA, or the United Kingdom and the ICO); the self-sign-up and school pick-list
  part shows only where the school pick-list is on.
- **Still to check** (in [brackets] in `pupils-apps.md`): whether DINO and Reading Ranger send
  answers to an AI marking service, and that it gets no names. The "Report a concern" link
  each app must show (rule 21) is not built yet; the notice already points to it.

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
