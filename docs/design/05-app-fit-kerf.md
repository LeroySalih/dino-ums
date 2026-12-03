# Does the design fit a second app? (Kerf Sabre)

Kerf (github.com/LeroySalih/Kerf-Sabre) is the likely second app. It already
built its own schools, staff, pupils, groups, sign-in methods and per-school
terms (`docs/ACCOUNTS.md`, `docs/PRODUCT.md` there). This checks each of those
against UMS, so the API stays app-agnostic.

| Kerf needs | UMS gives | Fit |
|---|---|---|
| Person id stable across sign-in methods (`Person` + linked `Identity`) | `person.id` in `sub`; Keycloak links Google/Microsoft/email to one account | ✓ Kerf can drop its `Identity` table |
| One person per school | one person per **group**; a single school is a group of one | ✓ For multi-school groups Kerf reads `school` from `caps` |
| Roles admin, teacher, technician, pupil | memberships `school_admin`, `teacher`, `technician`, `pupil` | ✓ same set |
| Kerf's "groups" (classes) by hand, CSV, or from DINO/Google/Microsoft | `class` with `join_code`; CSV import endpoint; Google/Microsoft import later | ✓ "Import from DINO" becomes "use UMS classes" |
| Group codes unique within a school; school code | `class.join_code` unique per school; `school.short_code` | ✓ |
| Pupil Cards: school code + group code + pupil ID + teacher-issued password | school code + pupil ID + PIN (Keycloak `pin` credential); PIN shown once | ✓ The group code is not needed to sign in with UMS (pupil ID is unique in the school); Kerf can still print it |
| Pupils ask to join a group; teacher approves | `class.join_policy = 'approval'`, join-request endpoints | ✓ |
| Per-school sign-in methods, Google domain / Microsoft tenant | `school_sign_in_method` | ✓ |
| Staff invites (7 days), only admins invite | `invitation`, rule table in 02 | ✓ |
| Several admins per school | many `school_admin` memberships | ✓ |
| Platform site admin (Leroy), support access only when the school allows it, logged | `is_platform_admin`, `support_access`, audit log | ✓ |
| Free/paid, per school; **terms** = features + limits + time-limited grants; default terms copied at signup | `plan` + `plan_feature` keyed by `app_code`, `entitlement_grant` with dates | ✓ with one gap below |
| Limits Kerf enforces (20 groups, 50 pupils/group, 20 files/pupil, laser groups) | `plan_feature` values Kerf reads; Kerf enforces | ✓ |
| Display names to staff of the same school only, never in logs | names not in tokens; `/v1/persons:lookup` only for staff capacities | ✓ |
| Archive vs permanent delete of pupils | `left` + 90 days, then `person.deleted` webhook | ⚠ Kerf keeps archived pupils until an admin deletes them; UMS deletes after 90 days. Kerf would follow UMS. |
| Station PCs (laser machines) with their own tokens | not people; stay as Kerf's own device tokens | ✓ out of scope for UMS |
| Kerf "one subscription per school" | subscription per group | ✓ same thing for a standalone school |

## Gaps and choices

1. **Copy-on-signup terms.** Kerf copies the default terms to each school at
   signup, so later default changes never touch existing schools. UMS
   references a plan, so changing a plan changes every group on it. To match
   Kerf, plans are versioned (`free-2026-12`), and a group keeps the version
   it started on until moved. Recommend versioned plan codes; no schema change
   needed.
2. **Per-app plans.** A school might pay for DINO but use Kerf free. With one
   active subscription per group this means a combined plan per combination.
   If apps are sold separately, allow one subscription per (group, app).
   Open question 7.
3. **Pupil passwords.** Kerf uses two-word passwords (`tiger-river`); UMS
   proposes a PIN. The Keycloak `pin` credential can accept either. Pick one
   format for all apps.
4. **Data residency.** Kerf's docs mention UK/EU GDPR. UMS keeps all identity
   data in KSA. A non-Saudi school using Kerf through UMS would have its
   rosters in KSA. Fine for launch; worth noting in Kerf's privacy notice.
