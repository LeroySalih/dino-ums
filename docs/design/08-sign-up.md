# Sign-up (built)

Leroy, Dec 4 2026: sign-up lives in UMS, not in each app. One account works
in every mr-salih.org app. Apps never build their own sign-up forms.

For now there is **no school creation or verification**. Teachers and pupils
sign up; a school admin invites teachers to an existing school (for example
BISAK senior school, migrated from DINO).

## The flow (Leroy, Dec 4)

1. **Pupils use every app without an account**, as guests. That is up to each
   app; UMS never forces a pupil to sign in.
2. **A teacher signs up with an email**, checked by a link.
3. **The teacher makes a class** in an app (`POST /v1/classes`).
4. **The teacher shares the class link** (`https://UMS/join/<code>`) **or the
   join code** (typed at `https://UMS/join`). Either opens the pupil's
   "make your account" page.
5. **The pupil picks a username or an email**, unique across all of UMS, and a
   password, and types their first and last name.
6. **No email check for pupils.** They wait until the teacher lets them in
   (Leroy, Dec 4: the teacher approves each one), then sign in with that
   username or email.

There is **no other pupil sign-up** (Leroy, Dec 4: class link or code only),
and **no age check** on class links (Leroy, Dec 4: the teacher invites and
approves every pupil). Teacher-made PIN cards still work as before.

### Teachers

```
App ─> UMS /signup?app=<client id>&return_to=<url>
   "Create teacher account" | "Sign in"
   ─> Keycloak registration form (Dino look): email, first name, last name
   ─> Keycloak emails a link; the teacher clicks it, then chooses a password
   ─> UMS /signup/callback: account + own solo group + app access
   ─> back to return_to, already signed in at Keycloak
```

- Teachers' passwords are only typed into Keycloak.
- Keycloak 26.8 asks for the password **after** the email check (its default
  when "Verify email" is on).
- "Email as username" is **off** in the realm, because pupils may have a
  username with no email (and so do PIN pupils). The registration form's
  username box is hidden by the theme and filled from the email
  (`js/dino-email-username.js`), so a teacher's username is their email.
- Keycloak's sign-in page links "Create an account" to UMS's page.
- **Sign in** (already have an account, for example from DINO) goes through
  the normal sign-in and comes straight back, with the app added.
- A Keycloak login with no UMS account gets `403 signup_required` with
  `details.signup_url` from `/v1/me/groups` and `/v1/context`.

### Pupils joining a class

| Page | What it does |
|---|---|
| `/join/<code>` (also `/signup/join/<code>`) | The class link. Shows the class name (and school), and the form: first name, last name, username or email, password twice. "Sign in and join" for someone who already has an account. |
| `/join` | A box to type the join code, then the same page. |

- Usernames: 3 to 30 of `a-z 0-9 - _` (no dots, so they can't clash with
  PIN logins `<school>.<pupil id>`). Or an email address. Checked against
  every UMS account and every Keycloak user (usernames and emails).
- UMS makes the Keycloak user with that username, the password, and **no
  email address on it**, so Keycloak never asks to verify one. The UMS
  account keeps it as `username` or `email`.
- Then a person in the class's group, a pending pupil membership and a
  pending class place. The teacher lets them in from the app
  (`/v1/classes/{id}/join-requests/{person_id}/approve`).
- At most 200 new pupil accounts an hour from one address (a whole school can
  share one).
- No password reset by email for pupils with a username. (Later: the teacher
  resets it from the app.)

### What sign-up makes

| Who | Account | Group | Person and roles |
|---|---|---|---|
| Teacher | email, country SA | new `solo_teacher` group, free plan | teacher in the hidden personal school; group owner |
| Teacher from an invitation | email | none of their own | teacher (or the invited role) at the inviting school |
| Pupil from a class link | username or email | the class's group | pupil, waiting for the teacher |

`country_consent_rule` and the 13+ rule from earlier today are no longer used
(no pupil self-signup). The table stays for later.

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
| POST | `/v1/classes` | Context token, teacher or school admin. `{ name, school_id?, subject?, year_group?, academic_year?, code? }`. A solo teacher leaves out `school_id`. Returns the class with a 6-character `join_code` (no 0/O/1/I/L) and `join_url`. |
| POST | `/v1/classes/join` | Keycloak token. `{ join_code }`, for a signed-in pupil joining another class. Same as the join page: pending until the teacher says yes. |
| GET | `/v1/classes/{id}/join-requests` | Teacher of the class or school admin |
| POST | `/v1/classes/{id}/join-requests/{person_id}/approve` · `/reject` | Same |

`GET /v1/me/classes` includes `join_code` and `join_url` for classes the
caller teaches. `class.join_policy = 'closed'` stops all joining; otherwise
every join waits for the teacher.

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
- Teachers resetting a username pupil's password, and rotating a leaked join code.
- Teachers asking to join a school without an invitation.
- Microsoft and Google sign-in.
