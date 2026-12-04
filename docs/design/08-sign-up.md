# Sign-up (built)

Leroy, Dec 4 2026: sign-up lives in UMS, not in each app. One account works
in every mr-salih.org app. Apps never build their own sign-up forms.

For now there is **no school creation or verification**. Teachers and pupils
sign up; a school admin invites teachers to an existing school (for example
BISAK senior school, migrated from DINO).

## How a person signs up

```
App "Create an account" ─> UMS /signup?app=<client id>&return_to=<url>
   UMS: teacher or pupil? country? (pupil: birth month and year)
   UMS: age gate (pupils) ── refused ──> "Ask your teacher for a pupil card" (nothing saved)
   ─> Keycloak registration form (Dino look): email, first name, last name
   ─> Keycloak emails a link; the person clicks it, then chooses a password
   ─> UMS /signup/callback: account + own group + app access
   ─> back to return_to, already signed in at Keycloak
```

- **Where the form lives** (Leroy, Dec 4): UMS asks the questions first, so the
  age gate runs before any account or email exists. Keycloak takes the email
  and password, so passwords are only ever typed into Keycloak.
- Keycloak 26.8 asks for the password **after** the email check (its default
  when "Verify email" is on), so nobody sets a password on an address they
  can't read.
- Keycloak's own sign-in page links "Create an account" to UMS's page (theme
  property `umsSignupUrl`, from `UMS_SIGNUP_URL`), so the age gate can't be
  skipped from there.
- The start page has just two buttons (Leroy, Dec 4): **Create teacher
  account** (straight to Keycloak's form; country Saudi Arabia) and **Sign in**.
  Pupil self-signup is at `/signup/pupil`, for apps that want to link to it.
- **Sign in**: someone who already has an account (for example from
  DINO) goes through the normal sign-in and comes straight back, with the app
  added.
- A Keycloak login with no UMS account (for example made in the admin
  console) gets `403 signup_required` with `details.signup_url` from
  `/v1/me/groups` and `/v1/context`; the app sends the person there to finish.

### What sign-up makes

| Who | Account | Group | Person and roles |
|---|---|---|---|
| Teacher | email, country | new `solo_teacher` group, free plan | teacher in the hidden personal school; group owner |
| Teacher from an invitation | email, country | none of their own | teacher (or the invited role) at the inviting school |
| Pupil 13+ (SA) | email, country, birth month | new `personal` group, free plan | owner of their personal group |

### Age gate

`country_consent_rule` per country: `min_signup_age`, `consent_age`,
`consent_method` (`none`, `school_only`, `parent_email`). Ages are whole years,
counting from the last day of the birth month, so nobody is counted older than
they are. A country with no row allows no pupil self-signup.

| Country | Rule (Leroy, Dec 4) |
|---|---|
| SA | 13 and over sign up alone, no parent check. Under 13: teacher-made pupil card. |
| others | none yet: pupils use a pupil card |

`parent_email` consent is in the table but not built; it shows the pupil
"ask your teacher" for now.

## Apps

- `app.return_urls`: URL prefixes UMS may send people back to. `return_to`
  must start with one; the first is the default.
- `app.access_policy`: `open` (anyone signed in may use it) or `approval`
  (new users wait).
- `app_access` records which apps each account uses: `signup`,
  `first_sign_in` (made by `POST /v1/context` the first time), `admin`, or
  `import` (every account migrated from DINO uses `dino`). `GET /v1/me/apps`
  lists them. Access is not an entitlement: features still come from plans.

So a teacher who signs up in the Materials Shop and later opens Dino simply
signs in; `POST /v1/context` adds Dino on the spot.

## Classes and join codes

| Method | Path | Who |
|---|---|---|
| POST | `/v1/classes` | Context token, teacher or school admin. `{ name, school_id?, subject?, year_group?, academic_year?, code?, join_policy? }`. A solo teacher leaves out `school_id`. Returns the class with a 6-character `join_code` (no 0/O/1/I/L). |
| POST | `/v1/classes/join` | Keycloak token. `{ join_code }`. Makes a person in the class's group (Leroy, Dec 3: history in the personal group stays there), a pupil membership and a class place: active for `open`, pending for `approval` (the default). |
| GET | `/v1/classes/{id}/join-requests` | Teacher of the class or school admin |
| POST | `/v1/classes/{id}/join-requests/{person_id}/approve` · `/reject` | Same |

`GET /v1/me/classes` now includes `join_code` for classes the caller teaches.

## Staff invitations

A school admin (or the group's owner or admin) invites by email. UMS stores
only a hash of the token. The link is `/signup/invite/<token>`; it works once,
for 14 days (`UMS_INVITE_DAYS`), and only for the invited email. A newer
invitation to the same email and school replaces the old link.

| Method | Path | Who |
|---|---|---|
| POST | `/v1/schools/{id}/invitations` | `{ email, role? }` (teacher, school_admin, technician). Returns `invite_url` when UMS couldn't email it. |
| GET | `/v1/schools/{id}/invitations` | School admin |
| DELETE | `/v1/invitations/{id}` | School admin: withdraw |
| POST | `/v1/invitations/{token}/accept` | Keycloak token, for apps that show the link themselves |
| POST/GET | `/v1/admin/invitations`, `/v1/admin/invitations/{id}/revoke` | Platform admin (Claude connector tools `invite_to_school`, `list_school_invitations`, `revoke_invitation`; emails masked in results) |

UMS sends the email itself with Keycloak's email settings (Resend), copied
into `UMS_SMTP_*` by `deploy/scripts/use-keycloak-email.sh`. Without them, the
link comes back to whoever invited.

## Not built yet

- School creation and verification (Leroy, Dec 4: too long for now).
- Parent-email consent for younger pupils.
- Teachers asking to join a school without an invitation.
- Microsoft and Google sign-in.
