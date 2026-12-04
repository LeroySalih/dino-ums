# 07 Billing: trials in UMS, paid plans through Paddle

Decided Dec 4, 2026 (Leroy): the 7-day free trial needs no card and runs in
UMS. Paddle (Paddle Billing) is only involved when someone in a group pays.

## Why not Paddle's own cardless trials

Paddle Billing has cardless trials (`trial_period.requires_payment_method:
false`), in early access as of late 2025. They were not used because:

- A Paddle customer and address must be created before the trial starts, so
  every school that only tries the product would be sent to Paddle, outside
  the Kingdom. With UMS trials, only paying groups reach Paddle.
- They are API-only (no Checkout, no customer portal, no Paddle trial emails),
  so UMS would build the trial flow anyway.
- Abuse rules (one trial per school domain) need UMS data.

## Model

Everything stays at group level, on the existing `subscription` table.

**Plans per app** (Leroy, Dec 4, 2026; migration `006_app_plans.sql`). Each
app sells its own plans. `plan.app_code` is null for a base plan that serves
every app (Free, the legacy School plan) and an app code for an app's own
plan. `subscription.scope` is `*` or that app code. A group always has exactly
one active `*` row and at most one active row per app. For an app, the
group's row for that app applies, else its `*` row. When a per-app plan ends
it simply ends (the base plan applies again); when the base plan ends the
group drops to Free.

New columns say where a row came from:

| `source` | Meaning |
|---|---|
| `default` | The default free plan; a group falls back to it whenever another plan ends |
| `admin` | Set by the platform admin (offline invoice, DINO import, comp) |
| `trial` | A trial: the trial plan with `is_trial` and `ends_at` = start + 7 days |
| `paddle` | Paid through Paddle; carries `paddle_subscription_id`, `paddle_customer_id`, `paddle_status` |

`ended_reason` records why a row ended: `trial_ended`, `trial_converted`,
`paid`, `paddle_canceled`, `paddle_paused`, `paid_period_lapsed`,
`admin_change`, `trial_started`.

Ending a plan changes only the plan. No class, pupil or history is touched.

New tables:

- `plan_price`: which Paddle price id buys which paid plan. Set per Paddle
  environment (sandbox and live ids differ) with the admin tool
  `set_billing_price`.
- `trial_claim`: one row per used trial key. Keys: the group; each verified
  school email domain in the group; and, for a solo teacher group, the
  account. Never deleted, so a trial cannot be repeated by leaving and
  rejoining, or by a teacher making a new group of one.
- `paddle_event`: every signed Paddle webhook, once, with the outcome
  (`applied`, `ignored`, `stale`, `unmatched`, `error`). Ids and statuses
  only, no names or emails.

## Flows

**Start a trial.** `POST /v1/groups/{id}/trial` with a context token for that
group. Allowed for group owner, billing or admin; a school admin of a
standalone school; the teacher of a solo teacher group. Refused when the
group already has a paid plan or any of its trial keys is used. The group
moves to `UMS_TRIAL_PLAN` (default `school`) until `ends_at`.

**Trial ends.** A sweep every 5 minutes (and every read of a group's plan)
ends due rows and starts the default free plan. Apps see the change because
the context token's `ent` (newest active `starts_at`) changes.

**Upgrade.** `POST /v1/groups/{id}/checkout` with `{ "price_id" }` or
`{ "plan_code" }`. UMS creates a Paddle transaction with the price and
`custom_data: { "ums_group_id": "<group id>" }` and returns the hosted
`checkout_url` (needs a default payment link in Paddle's checkout settings)
and `transaction_id` (for Paddle.js `Checkout.open({ transactionId })`). The
buyer types their own billing details into Paddle. UMS sends nothing about
people.

**Webhook.** `POST /v1/billing/paddle/webhook` (public; trusted only by the
`Paddle-Signature` HMAC-SHA256 over `ts:rawBody` with the destination's
secret, any `h1` matching, timestamp within 5 minutes). Subscribe the
destination to `subscription.created`, `subscription.updated`,
`subscription.activated`, `subscription.past_due`, `subscription.paused`,
`subscription.resumed`, `subscription.canceled`.

- The group is found by an earlier link to the Paddle subscription id, else
  by `custom_data.ums_group_id` (Paddle copies the checkout transaction's
  custom data to the subscription it creates).
- `active`, `trialing`, `past_due`: the group is on the plan its price maps
  to. A trial running at that moment ends as `trial_converted`. `ends_at` is
  the billing period end plus `UMS_PAID_GRACE_DAYS` (14), so a lost webhook
  cannot leave a group paid for ever; each renewal moves it on.
- `canceled`, `paused`: back to the free plan.
- An event older than the newest one applied for that subscription
  (`data.updated_at`) is recorded as `stale` and changes nothing. A repeated
  `event_id` is a no-op.
- A failure answers 500 so Paddle retries.

**Read.** `GET /v1/groups/{id}/subscription` (any member: plan, trial days
left, whether this caller can manage billing, whether the trial is used) and
`GET /v1/groups/{id}/entitlements?app=dino` (plan features, for apps). No
Paddle ids leave UMS through these.

**Admin.** `set_group_plan` now refuses to replace a plan paid through Paddle
unless `force: true` (ending it in UMS does not stop Paddle billing).
`billing_events` shows trial and paid counts and recent webhooks.

## The Materials Shop plans

From https://materials.mr-salih.org/pricing (Leroy, Dec 4, 2026). Starter, Pro
and Advanced are retired: their plans are inactive, their prices unlinked and
the sandbox products archived.

| Plan | Code | Price | Features (`material-shop`) |
|---|---|---|---|
| Teacher Free | `free` (base plan) | £0 | `max_classes` 1, `max_pupils_per_class` 30, `live_games` |
| Teacher | `materials-shop-teacher-paid` | £20/year | 5 classes, plus `pupil_history` (with spreadsheet download), `homework` |
| School Licence | `materials-shop-school` | £100/year | 20 classes school-wide (`max_classes_scope` "school"), covers every teacher, plus `shared_results`, `results_by_material`, `school_code` |

Annual only. Tax is **added on top** at checkout (`tax_mode: external`, Leroy Dec 4 08:40); Paddle is the
merchant of record. 14-day full refund. The 7-day no-card trial stays (Leroy,
Dec 4): the app starts it with `POST /v1/groups/{id}/trial` or
`/v1/me/trial` and `{ "plan_code": "materials-shop-school" }` (or the Teacher
plan). One trial per group, school domain or teacher account, across all apps.

When a plan ends the group is back on Teacher Free: nothing is deleted, the
app keeps the first class running and pauses the rest.

## Setting up Paddle (sandbox first)

1. In a Paddle **sandbox** account, create the catalog with
   `scripts/paddle-catalog.js` (below). No trial on any price (UMS runs the
   trial); tax is added on top.
2. Checkout settings: set a default payment link (any page on our domain
   that loads Paddle.js).
3. Developer tools > Authentication: create an API key. Notifications: add a
   destination `https://ums.mr-salih.org/v1/billing/paddle/webhook` with the
   subscription events above; copy its secret key.
4. On the server, in `deploy/.env`: `PADDLE_ENV=sandbox`, `PADDLE_API_KEY`,
   `PADDLE_WEBHOOK_SECRET`. Restart `ums`.
5. Link the prices: `docker compose exec ums node scripts/paddle-catalog.js --map`
   (or `set_billing_price` from Claude for a single price).
6. Test with Paddle's sandbox test cards, then repeat 1-5 against the live
   account with `PADDLE_ENV=production`.

## The catalog script

`testbed/ums/scripts/paddle-catalog.js` creates or updates one product per
plan in its `CATALOG` table (now the two Materials plans, annual, in GBP,
`tax_mode: external`, no trial). It tags everything with
`custom_data.ums_catalog`, so running it again updates in place instead of
duplicating, and it **archives** anything it made before that is no longer in
the table (prices for a dropped interval, and the old Starter/Pro/Advanced
products). Change amounts in `CATALOG` and run it again. It prints every
product and price id.

On the server, with `PADDLE_ENV=sandbox` and a sandbox `PADDLE_API_KEY` in
`deploy/.env`:

```sh
cd /opt/dino-ums/deploy
docker compose up -d --build ums
docker compose exec ums node scripts/paddle-catalog.js --dry-run
docker compose exec ums node scripts/paddle-catalog.js
```

It refuses `PADDLE_ENV=production` unless given `--production`.

`--map` also links each price to the UMS plan with the same key in
`plan_price`, and unlinks archived prices. Run it inside the `ums` container,
which has the database URL.

## Testing a checkout from the server

There is no billing page in an app yet, so `scripts/billing-test.js` drives
it from the `ums` container: `new-group` (a throwaway standalone school on
Free), `trial <group>`, `checkout <group> <plan|price>` (prints Paddle's
checkout URL; sandbox only unless `--production`) and `status <group>` (plan
plus that group's Paddle events).

UMS always returns its own checkout URL, `https://UMS_DOMAIN/billing/checkout?_ptxn=...` (not Paddle's default link), a
plain page that loads Paddle.js with `PADDLE_CLIENT_TOKEN` and opens the
checkout. Set that page as Paddle's default payment link.

## Teacher plans and school licences

Decided Dec 4, 2026 (Leroy): teachers in one school can each have their own
plan; a paid school licence covers all its teachers; while it does, each
covered teacher's personal Paddle subscription is **paused**, and it
**resumes** when the licence ends. While paused, the licence's features also
apply to the teacher's own classes outside the school. No refund for overlap.

- **Personal plan** = the plan of the teacher's `solo_teacher` group.
  `POST /v1/me/trial` and `POST /v1/me/checkout` (context token, teachers
  only) create that group if needed and trial or buy on it. Refused with 409
  `covered_by_school_licence` while a licence covers them.
- **Licence** = an active, paid, non-trial subscription (Paddle or admin) on a
  school or organisation group. A school trial is not a licence. Licences are
  per app too: a licence covers, and pauses, only the teacher's plan in the
  same scope (a Materials School Licence pauses a Materials Teacher plan).
- **What a person gets** (`GET /v1/me/entitlements?app=`): the best by
  `plan.rank` of their group's plan and, for a teacher, their personal plan
  (or, while it is paused for a licence, the best covering licence). The
  response says which (`source`: `group`, `personal`, `school_licence`).
  The context token's `ent` now changes when any of these change.
- **Pause and resume** (`syncLicencePauses`, run on the 5-minute sweep and
  right after any applied webhook): covered teacher with a live Paddle
  subscription → `POST /subscriptions/{id}/pause` with `effective_from:
  next_billing_period` (no paid time is cut short); no longer covered →
  before the pause starts, `PATCH` `scheduled_change: null`; after, `POST
  /resume` `immediately`. Tracked in `licence_pause`; Paddle errors are kept
  and retried.

## Not done yet

- Emails to a teacher when their plan pauses and before it resumes (the draft terms promise these).
- Serving the legal pages (terms, privacy, refunds, contact) at `/legal/*` once Leroy approves the text.

- A billing page in an app (trial button, upgrade, "trial ends in N days").
  The API is ready for it.
- Reminder emails before a trial ends (UMS can send through Resend).
- Paddle customer portal links for paying groups (update card, invoices).
- `entitlements.changed` webhooks to apps (03-api.md).
