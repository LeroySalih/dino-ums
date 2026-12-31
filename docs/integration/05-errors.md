# Errors and what to tell people

Every UMS error is `{ "error": "<code>", "message": "<for developers>", "details"?: {...} }`.
Branch on `error`, never on `message` or only on the HTTP status. Don't show `message` to
people; show the text below. Log the code, never the token or any name.

Replace `<app>` with your app's name.

## Sign-in and renewal (`GET /v1/me/groups`, `POST /v1/context`)

| Status | `error` | Meaning | Tell the person / do |
|---|---|---|---|
| 401 | `no_token`, `bad_token` | Missing, expired or wrong token | Refresh the Keycloak token and retry once; if that fails, signed out: "Please sign in again." |
| 403 | `unknown_client` | UMS doesn't know your Keycloak client | A setup fault (checklist A1/A2). "Sign-in isn't set up for <app> yet." Tell Leroy. |
| 403 | `signup_required` | Keycloak login exists, UMS account not finished | "Your account isn't finished. Ask your teacher." **No link to any sign-up page.** |
| 403 | `account_not_active` | Account suspended or closed | "Your account is switched off. Ask your school." |
| 403 | `app_holds_no_personal_data` | The app is set up in UMS as a no-personal-data app | Setup fault. Tell Leroy. |
| 403 | `app_not_for_no_school` | The person is only in a class without a school, while that flow is off for your app | "This app doesn't take classes without a school." |
| 403 | `use_ums_class_page` | Making a class or pupil, or resetting a PIN or password, in a class without a school | Link the teacher to `details.url`. |
| 403 | `class_code_closed` | A pupil of a class without a school whose teacher has closed the class code | "Your teacher has closed this class. Ask your teacher." |
| 403 | `no_school` | Not in any verified school | "Your account isn't in a school that uses mr-salih.org apps." |
| 403 | `school_archived` | Their only school was archived (it left, or was a test school) | "Your school no longer uses mr-salih.org apps. Ask your school." |
| 403 | `not_in_group` | The `group_id` you sent isn't one of theirs | Show the group picker again. |
| 409 | `group_required` | Several groups, none chosen | Show the group picker. |
| 403 | `school_data_expired` | Agreement ended over 12 months ago | "Your school's account has closed." |
| 403 | `school_agreement_required` | No agreement yet; pupils and parents can't sign in | "Your school hasn't finished setting up yet. Ask your teacher." |
| 403 | `app_not_enabled` | The school hasn't switched your app on (`details.app` names the app code UMS took your client to be). Also the answer to a call about a class or pupil of a school in the same trust that has your app off | "Your school hasn't switched on <app> yet. Ask your school admin." |
| 403 | `parent_access_off` | A parent whose children's schools have all switched parent access off | "Your child's school has switched off parent access." |
| 403 | `school_flow_off` | A school's staff, pupil or parent, while School is off for your app | "Signing in with a school account is switched off for now." |
| 403 | `no_role` | They are in the group but have no role left there: for example, every role ended, or they only wait to be let into a class | "Your school hasn't given your account a role yet. Ask your teacher." |
| 403 | `app_not_for_self_signup` | An account made at home (by the pupil, or by a parent), while that flow is off for your app | "<app> needs a school account. Ask your teacher if your school uses it." |
| 403 | `app_access_pending` | App needs approval and hasn't given it | "<app> hasn't let your account in yet." |
| 403 | `app_access_revoked` | Access was taken away | "<app> no longer lets your account in." |

UMS records every refused `POST /v1/context` in its audit log as
`context.refused.<code>` (ids, app and error code only), so Leroy can see why
a sign-in was refused with the connector's `audit_log` (action `context.refused`).
Which classes your app's licence covers never refuses a sign-in: read `licensed`
from `GET /v1/me/classes` afterwards.

At **renewal**, any 403 ends the session: show the matching message, not just "signed out".

## Calls with a context token

| Status | `error` | Meaning | Do |
|---|---|---|---|
| 400 | `bad_request` | Missing or wrong field | Fix the request; show "Something was missing" to the person. |
| 403 | `forbidden` | None of the person's capacities allows it | Hide the action for this person. |
| 404 | `not_found` | No such thing **in this group** (also used for other groups' ids) | Treat as gone. |
| 403 | `school_read_only` | Agreement ended: no writes | Show the read-only banner ([03-context-token.md](03-context-token.md)). |
| 403 | `school_agreement_required` | Pupil features before the agreement | "Your school needs to sign its data agreement in UMS first." |
| 403 | `teacher_flow_off` | Joining a class by code, or making PIN-card pupils, while Teacher is switched off, for all apps or for yours | "New pupils can't join classes at the moment." |
| 409 | `separate_account_needed` | An account that is not, and never was, a pupil in this school group tried to join a class | Show `message` from UMS, and link to the class page: the pupil makes a separate account for school there. |
| 403 | `school_flow_off` | Inviting staff, or accepting an invitation, while School is switched off, for all apps or for yours | "New staff can't be added at the moment." |
| 403 | `school_admins_only` | A teacher tried to make a class | Hide the action for teachers. "Only a school admin can make classes. Ask your school admin." |
| 403 | `school_not_verified` | Making a class in a school that isn't verified | "Your school isn't verified yet." |
| 403 | `adult_account_required` | A pupil's account tried to pay, start a trial or link as a parent | Hide the action for pupils. "Ask a parent or your school." |
| 403 | `parent_access_off` | The school switched parent access off | "Your school doesn't use parent accounts." |
| 404 | `bad_code` | Parent code wrong, used, cancelled or out of date | "That code doesn't work. Check it, or ask the school for a new one." |
| 410 | `parent_codes_stopped` | Making or using a parent code on a UMS where schools send parents an email instead (version 1.1) | Show `message`. For staff, link to `details.url`, where they type the address. |
| 429 | `too_many_tries` | 10 wrong parent codes in an hour | "Too many tries. Try again in an hour." |
| 409 | `used_elsewhere` | Password or PIN reset for a login that also opens something outside this school group (`details.reset_by`: `own_email`, `parent` or `mr_salih`) | Show `message` from UMS: it says who can reset it. |
| 409 | `not_a_pupil` | Password reset for a staff account | "Staff reset their own password from the sign-in page." |
| 409 | `no_school_email`, `no_classes` | Teacher export can't be sent | Show the reason in plain words. |
| 503 | `email_not_configured` | UMS can't send email | "Try again later." |
| 409 | `access_rules_off` | Setting a pupil field before the school's access rules are on | "This can't be changed yet. Ask your school admin." |
| 503 | `field_key_missing` | This UMS server can't encrypt pupils' extra details yet | "This can't be saved at the moment." Tell Leroy. |
| 403 | `forbidden` (pupil field) | The access rules don't allow this change through your app | "You can't change this for this pupil." |
| 503 | `access_check_failed` | UMS couldn't check the pupil data access rules, so it sent nothing | "Pupil details can't be shown right now. Try again later." |
| 500 | `internal` | UMS fault | "Something went wrong. Try again." Log the code and time. |

## Sending your functions (`PUT /v1/apps/functions`)

`400 bad_request`, `400 flow_not_allowed` (a flow that a design rule forbids for that function) and `403 app_token_required`: nothing was
saved, and the release stops. See [08-functions.md](08-functions.md).

## Your app's own codes

Use the same style in your own API so both read alike:

| Status | `error` | When |
|---|---|---|
| 403 | `school_read_only` | Any write while `data` is `read_only` |
| 403 | `function_off` | A function that is off for this person's flow ("This part of <app> isn't open yet."), with `details.function` |
| 403 | `class_not_covered` | New work in a class with `licensed: false` ("Your school hasn't added this class to <app>.") |
