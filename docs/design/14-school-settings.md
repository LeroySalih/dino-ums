# School settings and breach contact

GDPR design rules 5, 8, 11 and 16 (company-wide design requirements, Leroy, 20 Dec 2026);
GDPR day 3. Code: `testbed/ums/src/schoolsettings.js`, migration `027_school_settings.sql`.

## Who decides

The **school** decides, through its school admins, on the school page in UMS
(`/school/<id>?section=settings` and `?section=breach`). Pupils in a school have no privacy
settings of their own. Site admin (`/admin/schools/<id>?tab=settings`) and the admin
connector (`get_school`) can see the settings but not change them. Every change is in the
audit log (`school.settings`, `school.breach_contact`), with ids and on/off values only.

Pupils who sign up on their own (GDPR day 7) will get the same private defaults; they are
the only pupils who may change their own.

## Settings and their defaults

Each starts at the most private value the rule allows.

| Setting | Column on `school` | Starts | Rule |
|---|---|---|---|
| Leaderboards | `pupil_leaderboards` | off | 5, 8 |
| Rankings | `pupil_rankings` | off | 5, 8 |
| Showing work to other pupils | `pupil_sharing` | off | 5 |
| Parent access | `parent_access` | **on** | 11 |
| Tests and scores | `parent_scores` | on | 11 |
| Recent practice | `parent_practice` | on | 11 |
| Progress by topic | `parent_topics` | on | 11 |
| Working out | `parent_working_out` | off | 11, 20 |
| Written answers | `parent_written_answers` | off | 11, 20 |
| Class and school averages for parents | `parent_averages` | off (groups of 10+, average only) | 11 |
| Share anonymous totals | `anonymised_use` | off (school opts in) | 11 |
| Identifiable use (e.g. the school's learning-gains results) | `identifiable_use` | off (school opts in) | 11 |

Anonymous totals were on by default until December 2026; migration 057 set every school to off.
A pupil who objects, or whose parent does, is left out of future totals: a site admin records it on the
person's page (`person.no_anonymous_totals`, audited as `person.totals_objection`). Apps read the result for
each pupil as `pupil.in_totals`. No total may cover fewer than 10 pupils or name a school. Comparing with
other schools' totals is not built yet.

Apps read them with `GET /v1/me/school-settings` (docs/integration/04-api.md) and must not
offer what is off. Whether an app has leaderboards or rankings at all, and how it names
pupils in them, is decided app by app and recorded in that app's GDPR supplement (rule 8).

### What parents see, item by item

Leroy, Dec 30 2026: schools control which items parents see. The six rows above from tests and scores to averages each have a tick
under Privacy and parents, and count only while parent access is on. Working out is one tick for tests and for extra practice a teacher set. Written answers (Leroy, Dec 31 2026) is a tick of its own, for what a pupil writes in
Reading Ranger, in tests handed in. Both start off, because settings start at the most private level (Leroy: "follow the gdpr docs"); scores, practice and topics start on, because the
school agreement (14.1) and rule 11 give parents their child's progress by default. The columns (migrations 064 and 067) are null until a school
changes one, so the starting value is in one place, `SETTINGS` in the code.

Apps get the final answers as `parents.sees`, and a pupil's own as `pupil_notice.parent_sees`. UMS holds no scores or
working out itself, so each app must leave out what is off. While a parent can see working out or written answers, the pupil privacy notice says so, and is shown again when a school first opens either.
A school's additional fields have their own choice of who sees them (`pupil_field_role`); the settings page lists those open to parents.

### Parent access off

UMS enforces it itself: `parent_access_allowed(pupil)` (SQL) is false when any school where
the child is an active pupil has parent access off. Such children drop out of the parent's
`guardian` capacity in the token and out of `/v1/me/children`; a guardian membership at that
school gives no capacity; and a person who is only a parent there is refused a context token
with `403 parent_access_off`. Staff are never affected. Parent link codes (GDPR day 6) check
the same setting.

## Breach contact (rule 16)

Who mr-salih.org tells first if the school's data is in a breach (within 24 hours of finding
it), and how:

- **Contact**: one active member of staff with an email sign-in, or, until the school chooses
  one, **every active school admin**. If the chosen person leaves, it falls back to the school
  admins and the page says so.
- **Also email** (optional): e.g. the school's data protection officer. When the school has an
  email domain, the address must be on it (or a subdomain).
- **Alert by**: email, or email and a phone call (then a phone number is needed).

The addresses and the phone are shown only on the school's own page and on site admin's
web-only read (`admin.read.breach_contact`), for the breach procedure. The connector and the
audit log see only ids and whether an address or phone is set. The school export includes them.
