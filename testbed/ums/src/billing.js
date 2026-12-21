// Billing: plans per group, 7-day trials run by UMS, and paid plans bought
// through Paddle. See docs/design/07-billing.md.
//
// Rules that hold everywhere here:
// - A group has exactly one active subscription row at a time. Ending one
//   always starts the next (the default free plan when nothing else).
// - A trial never reaches Paddle. Paddle sees a group only when someone in it
//   opens checkout, and then only the group id (custom_data.ums_group_id).
// - Paddle webhooks are applied once each (paddle_event), and an older event
//   for a subscription never overwrites a newer one (paddle_updated_at).
import { installation } from "./installation.js";
import { config } from "./config.js";
import { isPupilAccount } from "./parents.js";
import { audit } from "./people.js";
import { paddleApi, paddleConfigured } from "./paddle.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

const SUB_COLS = `s.id, s.group_id, s.scope, s.plan_code, p.name as plan_name, p.tier, p.rank, s.status, s.source, s.is_trial,
  s.starts_at, s.ends_at, s.paddle_status, s.paddle_subscription_id`;

/** A plan's scope: its app code, or "*" for a base plan that serves every app. */
export async function scopeOf(db, planCode) {
  const p = (await db.query(`select app_code from plan where code = $1`, [planCode])).rows[0];
  if (!p) throw fail(400, "bad_request", `No plan ${planCode}`);
  return p.app_code ?? "*";
}

const SYSTEM = { capacity: "system", via: "ums-billing" };

// --- reading -------------------------------------------------------------------

/** The group's active subscription in one scope ("*" = its base plan), after ending any that are due. */
export async function currentSubscription(db, groupId, scope = "*") {
  await expireDue(db, { groupId });
  return (await db.query(
    `select ${SUB_COLS} from subscription s join plan p on p.code = s.plan_code
      where s.group_id = $1 and s.status = 'active' and s.scope = $2`, [groupId, scope])).rows[0] ?? null;
}

/** All of the group's active subscriptions: its base plan and any per-app plans. */
export async function activeSubscriptions(db, groupId) {
  await expireDue(db, { groupId });
  return (await db.query(
    `select ${SUB_COLS} from subscription s join plan p on p.code = s.plan_code
      where s.group_id = $1 and s.status = 'active' order by s.scope`, [groupId])).rows;
}

/** The plan that applies to one app: the group's plan for that app if it has one, else its base plan. */
export async function planForApp(db, groupId, appCode) {
  return (appCode ? await currentSubscription(db, groupId, appCode) : null) ?? await currentSubscription(db, groupId, "*");
}

/** Features of the group's plan for one app, or of its base plan for all apps ("app.feature" keys). */
export async function entitlements(db, groupId, appCode = null) {
  const sub = await planForApp(db, groupId, appCode);
  if (!sub) return { subscription: null, features: {} };
  const rows = (await db.query(
    `select app_code, feature_key, value from plan_feature
      where plan_code = $1 and ($2::text is null or app_code = $2) order by app_code, feature_key`, [sub.plan_code, appCode])).rows;
  const features = {};
  for (const r of rows) features[appCode ? r.feature_key : `${r.app_code}.${r.feature_key}`] = r.value;
  return { subscription: publicSub(sub), features };
}

/** What a group member may see about the subscription. */
export function publicSub(s) {
  return {
    app: s.scope === "*" ? null : s.scope, plan_code: s.plan_code, plan_name: s.plan_name, tier: s.tier, source: s.source, is_trial: s.is_trial,
    starts_at: s.starts_at, ends_at: s.ends_at,
    trial_days_left: s.is_trial && s.ends_at ? Math.max(0, Math.ceil((new Date(s.ends_at) - Date.now()) / 86_400_000)) : null,
    payment_status: s.source === "paddle" ? s.paddle_status : null,
  };
}

// --- changing ------------------------------------------------------------------

/** Ends the group's active subscription in next's scope (if any) and starts `next`. Returns the new row. */
async function replaceActive(db, groupId, next, { endStatus = "cancelled", reason }) {
  await db.query(`select id from "group" where id = $1 for update`, [groupId]);
  const scope = await scopeOf(db, next.plan_code);
  const before = (await db.query(`select * from subscription where group_id = $1 and status = 'active' and scope = $2 for update`,
    [groupId, scope])).rows[0] ?? null;
  if (before) {
    await db.query(`update subscription set status = $2, ends_at = least(coalesce(ends_at, now()), now()), ended_reason = $3 where id = $1`,
      [before.id, endStatus, reason]);
  }
  const row = (await db.query(
    `insert into subscription (group_id, plan_code, status, starts_at, ends_at, source, is_trial, billing_ref, created_by,
                               paddle_subscription_id, paddle_customer_id, paddle_status, paddle_price_id, paddle_updated_at, scope)
     values ($1,$2,'active',now(),$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning *`,
    [groupId, next.plan_code, next.ends_at ?? null, next.source, next.is_trial ?? false, next.billing_ref ?? null, next.created_by ?? null,
     next.paddle_subscription_id ?? null, next.paddle_customer_id ?? null, next.paddle_status ?? null, next.paddle_price_id ?? null,
     next.paddle_updated_at ?? null, scope])).rows[0];
  return { before, after: row };
}

/**
 * Ends one active subscription. A base plan is always replaced by the default
 * free plan; a per-app plan simply ends, leaving the base plan to apply.
 * Returns the replacement row, or null.
 */
async function endActive(db, row, { endStatus, reason }) {
  if (row.scope === "*") {
    const { after } = await replaceActive(db, row.group_id, { plan_code: await defaultPlan(db), source: "default" }, { endStatus, reason });
    return after;
  }
  await db.query(`update subscription set status = $2, ends_at = least(coalesce(ends_at, now()), now()), ended_reason = $3 where id = $1`,
    [row.id, endStatus, reason]);
  return null;
}

async function defaultPlan(db) {
  const p = (await db.query(`select code from plan where is_default and active limit 1`)).rows[0];
  if (!p) throw new Error("no active default plan");
  return p.code;
}

/**
 * Ends every active subscription whose ends_at has passed (or only the given
 * group's) and moves those groups to the default free plan. Data is untouched:
 * only the plan changes. Run on a timer and before every read.
 */
export async function expireDue(db, { groupId = null } = {}) {
  const due = (await db.query(
    `select id, group_id, scope, is_trial, source, plan_code from subscription
      where status = 'active' and ends_at is not null and ends_at <= now() and ($1::uuid is null or group_id = $1)`, [groupId])).rows;
  if (!due.length) return 0;
  for (const s of due) {
    const reason = s.is_trial ? "trial_ended" : s.source === "paddle" ? "paid_period_lapsed" : "ended";
    // Re-check under the lock: another sweep may have done it.
    await db.query(`select id from "group" where id = $1 for update`, [s.group_id]);
    const still = await db.query(`select 1 from subscription where id = $1 and status = 'active' and ends_at <= now()`, [s.id]);
    if (!still.rowCount) continue;
    const after = await endActive(db, s, { endStatus: "expired", reason });
    await audit(db, { ...SYSTEM, groupId: s.group_id, action: `billing.${reason}`, targetType: "subscription", targetId: after?.id ?? s.id,
      before: { plan_code: s.plan_code, source: s.source }, after: { plan_code: after?.plan_code ?? null, scope: s.scope } });
  }
  return due.length;
}

/** Ends due subscriptions now and every `seconds` after. Returns a stop function. */
export function startSweep(pool, seconds = config.billing.sweepSeconds) {
  const run = async () => {
    const client = await pool.connect();
    try {
      await client.query("begin");
      const n = await expireDue(client);
      await client.query("commit");
      if (n) console.log(`[billing] ended ${n} due subscription(s)`);
    } catch (e) {
      await client.query("rollback").catch(() => {});
      console.error("[billing] sweep failed:", e.message);
    } finally {
      client.release();
    }
  };
  run();
  const t = setInterval(run, seconds * 1000);
  t.unref();
  return () => clearInterval(t);
}

// --- who may manage a group's billing -------------------------------------------

/** The capacity under which this caller may start a trial or buy a plan for their group, or null. */
export async function billingCapacity(db, ctx) {
  const caps = ctx.caps ?? [];
  // Rule 7 (Leroy, Dec 20 2026): only adults pay. A pupil's account never can.
  if (caps.some((c) => c.r === "pupil" || c.r === "home_pupil")) return null;
  if (ctx.acct && await isPupilAccount(db, ctx.acct)) return null;
  for (const r of ["group_owner", "group_billing", "group_admin"]) if (caps.some((c) => c.r === r)) return `${r}:group:${ctx.grp}`;
  const g = (await db.query(`select kind from "group" where id = $1`, [ctx.grp])).rows[0];
  if (!g) return null;
  // A standalone school: its school admins run it.
  if (g.kind === "school") {
    const a = caps.find((c) => c.r === "school_admin");
    if (a) return `school_admin:school:${a.school}`;
  }
  return null;
}

/**
 * Billing is for schools only (Leroy, Dec 5, 2026): the group must be a school
 * or organisation with at least one verified school.
 */
export async function assertSchoolGroup(db, g) {
  // A child's home account (Dec 21 2026, GDPR rules 7 and 10): the parent buys
  // any paid tier, only where this installation has parent home accounts on.
  // billingCapacity keeps the child (home_pupil) out.
  if (g.kind === "home") {
    if (!installation().parentHomeAccounts) throw fail(403, "school_billing_only", "Only schools can have a trial or buy a plan");
    return;
  }
  if (!["school", "organisation"].includes(g.kind)) throw fail(403, "school_billing_only", "Only schools can have a trial or buy a plan");
  const ok = (await db.query(
    `select 1 from school where group_id = $1 and verification = 'verified' and not is_personal and status = 'active' limit 1`, [g.id])).rowCount;
  if (!ok) throw fail(403, "school_not_verified", "The school must be verified before it can have a trial or buy a plan");
}

// --- trials ----------------------------------------------------------------------

/**
 * Starts the group's one free trial of the trial plan. Refused when the group
 * is on a paid plan already, or when the group or one of its verified school
 * email domains has had a trial before. Only school groups (with a verified
 * school) can have a trial or buy: there is no personal teacher billing
 * (Leroy, Dec 5, 2026).
 */
export async function startTrial(db, { groupId, accountId, personId, capacity, via, planCode = null }) {
  if (!(config.billing.trialDays > 0)) throw fail(403, "trials_off", "Free trials are not offered");
  const code = planCode ?? config.billing.trialPlan;
  const plan = (await db.query(`select code, tier from plan where code = $1 and active`, [code])).rows[0];
  if (!plan || plan.tier !== "paid") throw fail(400, "bad_request", `${code} is not an active paid plan`);
  const g = (await db.query(`select id, kind, status from "group" where id = $1 for update`, [groupId])).rows[0];
  if (!g || g.status !== "active") throw fail(404, "not_found", "No such active group");
  await assertSchoolGroup(db, g);

  const cur = await currentSubscription(db, groupId, await scopeOf(db, plan.code));
  if (cur?.tier === "paid") throw fail(409, cur.is_trial ? "trial_active" : "already_paid",
    cur.is_trial ? "This group's trial is already running" : "This group is already on a paid plan");

  const keys = [["group", groupId]];
  const domains = (await db.query(
    `select distinct lower(email_domain::text) d from school
      where group_id = $1 and verification = 'verified' and email_domain is not null and not is_personal`, [groupId])).rows;
  for (const { d } of domains) keys.push(["domain", d]);

  const used = (await db.query(
    `select key_type from trial_claim where (key_type, key_value) in (select * from unnest($1::text[], $2::text[]))`,
    [keys.map((k) => k[0]), keys.map((k) => k[1])])).rows;
  if (used.length) {
    throw fail(409, "trial_used", used[0].key_type === "group" ? "This group has already had its free trial"
      : used[0].key_type === "domain" ? "A school with this email domain has already had a free trial"
      : "You have already had a free trial");
  }

  const endsAt = new Date(Date.now() + config.billing.trialDays * 86_400_000).toISOString();
  const { after } = await replaceActive(db, groupId,
    { plan_code: plan.code, source: "trial", is_trial: true, ends_at: endsAt, created_by: accountId }, { reason: "trial_started" });
  for (const [t, v] of keys) {
    await db.query(`insert into trial_claim (key_type, key_value, group_id, subscription_id) values ($1,$2,$3,$4)`, [t, v, groupId, after.id]);
  }
  await audit(db, { actorAccount: accountId, actorPerson: personId, capacity, via, groupId, action: "billing.trial_start",
    targetType: "subscription", targetId: after.id, after: { plan_code: plan.code, ends_at: endsAt } });
  return after;
}

// --- checkout ----------------------------------------------------------------------

/**
 * Creates a Paddle checkout for the group. Paddle gets the price and the group
 * id only; the buyer types their own billing details into Paddle's checkout.
 * Returns Paddle's hosted checkout URL (needs a default payment link set in
 * Paddle > Checkout settings) and the transaction id for Paddle.js.
 */
export async function createCheckout(db, { groupId, priceId, planCode }) {
  if (!paddleConfigured()) throw fail(503, "billing_not_configured", "Paddle is not configured on this server");
  const g = (await db.query(`select id, kind, status from "group" where id = $1`, [groupId])).rows[0];
  if (!g || g.status !== "active") throw fail(404, "not_found", "No such active group");
  await assertSchoolGroup(db, g);
  const prices = (await db.query(
    `select pp.paddle_price_id, pp.plan_code from plan_price pp join plan p on p.code = pp.plan_code
      where pp.active and p.active and p.tier = 'paid'
        and ($1::text is null or pp.paddle_price_id = $1) and ($2::text is null or pp.plan_code = $2)
      order by pp.created_at`, [priceId ?? null, planCode ?? null])).rows;
  if (!prices.length) throw fail(400, "bad_request", "No Paddle price for that plan");
  if (!priceId && prices.length > 1) throw fail(400, "price_required", `Choose one of: ${prices.map((p) => p.paddle_price_id).join(", ")}`);
  const price = prices[0];

  const cur = await currentSubscription(db, groupId, await scopeOf(db, price.plan_code));
  if (cur?.source === "paddle") throw fail(409, "already_paid", "This group already has a paid subscription for this app");
  const known = (await db.query(
    `select paddle_customer_id from subscription where group_id = $1 and paddle_customer_id is not null order by starts_at desc limit 1`,
    [groupId])).rows[0];

  const txn = await paddleApi("POST", "/transactions", {
    items: [{ price_id: price.paddle_price_id, quantity: 1 }],
    custom_data: { ums_group_id: groupId },
    ...(known ? { customer_id: known.paddle_customer_id } : {}),
  });
  // Always send buyers to UMS's own checkout page (it loads Paddle.js), whatever
  // Paddle's default payment link is set to. Paddle's own URL is kept as a fallback.
  const checkoutUrl = config.publicUrl.startsWith("https://")
    ? `${config.publicUrl.replace(/\/$/, "")}/billing/checkout?_ptxn=${encodeURIComponent(txn.id)}`
    : txn.checkout?.url ?? null;
  return { transaction_id: txn.id, checkout_url: checkoutUrl, plan_code: price.plan_code, price_id: price.paddle_price_id,
    paddle_env: config.paddle.env };
}

// --- Paddle webhooks -----------------------------------------------------------------

const ENTITLED = new Set(["active", "trialing", "past_due"]);

/**
 * Applies one verified Paddle event. Returns the paddle_event outcome.
 * Only subscription.* events change plans; transaction.* events are recorded
 * for the trail and otherwise ignored.
 */
export async function applyPaddleEvent(db, evt) {
  const seen = await db.query(`select 1 from paddle_event where event_id = $1`, [evt.event_id]);
  if (seen.rowCount) return { outcome: "duplicate" };

  const record = async (outcome, groupId, subId, note) => {
    await db.query(
      `insert into paddle_event (event_id, event_type, occurred_at, group_id, paddle_subscription_id, outcome, note)
       values ($1,$2,$3,$4,$5,$6,$7) on conflict do nothing`,
      [evt.event_id, evt.event_type, evt.occurred_at ?? null, groupId ?? null, subId ?? null, outcome, note ?? null]);
    return { outcome, group_id: groupId ?? null, note: note ?? null };
  };

  if (!String(evt.event_type ?? "").startsWith("subscription.")) return record("ignored", null, null, null);
  const d = evt.data ?? {};
  const subId = d.id;
  if (!subId) return record("error", null, null, "no data.id");

  // Which group: our own link first, then the id we put in checkout.
  const linked = (await db.query(
    `select group_id from subscription where paddle_subscription_id = $1 order by starts_at desc limit 1`, [subId])).rows[0];
  let groupId = linked?.group_id ?? null;
  const claimed = d.custom_data?.ums_group_id;
  if (!groupId && typeof claimed === "string" && /^[0-9a-f-]{36}$/i.test(claimed)) {
    const g = (await db.query(`select id from "group" where id = $1`, [claimed])).rows[0];
    groupId = g?.id ?? null;
  }
  if (!groupId) return record("unmatched", null, subId, "no UMS group for this subscription");

  await db.query(`select id from "group" where id = $1 for update`, [groupId]);
  const mine = (await db.query(`select * from subscription where group_id = $1 and status = 'active' and paddle_subscription_id = $2`,
    [groupId, subId])).rows[0] ?? null;
  const updatedAt = d.updated_at ? new Date(d.updated_at) : evt.occurred_at ? new Date(evt.occurred_at) : new Date();
  const last = (await db.query(
    `select max(paddle_updated_at) t from subscription where paddle_subscription_id = $1`, [subId])).rows[0].t;
  if (last && new Date(last) > updatedAt) {
    return record("stale", groupId, subId, "older than what UMS has");
  }

  const status = d.status;
  if (ENTITLED.has(status)) {
    const priceIds = (d.items ?? []).map((i) => i.price?.id ?? i.price_id).filter(Boolean);
    const map = (await db.query(
      `select pp.paddle_price_id, pp.plan_code from plan_price pp where pp.paddle_price_id = any($1::text[])`, [priceIds])).rows;
    if (!map.length) return record("unmatched", groupId, subId, `no plan for price(s) ${priceIds.join(",")}`);
    const active = mine ?? (await db.query(`select * from subscription where group_id = $1 and status = 'active' and scope = $2`,
      [groupId, await scopeOf(db, map[0].plan_code)])).rows[0] ?? null;
    const periodEnd = d.current_billing_period?.ends_at ?? null;
    const endsAt = periodEnd ? new Date(new Date(periodEnd).getTime() + config.billing.paidGraceDays * 86_400_000).toISOString() : null;
    const fields = {
      plan_code: map[0].plan_code, ends_at: endsAt, paddle_customer_id: d.customer_id ?? null, paddle_status: status,
      paddle_price_id: map[0].paddle_price_id, paddle_updated_at: updatedAt.toISOString(),
    };
    if (active?.paddle_subscription_id === subId) {
      await db.query(
        `update subscription set plan_code = $2, ends_at = $3, paddle_customer_id = $4, paddle_status = $5, paddle_price_id = $6,
                paddle_updated_at = $7 where id = $1`,
        [active.id, fields.plan_code, fields.ends_at, fields.paddle_customer_id, fields.paddle_status, fields.paddle_price_id, fields.paddle_updated_at]);
      await audit(db, { ...SYSTEM, groupId, action: "billing.paddle_update", targetType: "subscription", targetId: active.id,
        before: { plan_code: active.plan_code, paddle_status: active.paddle_status }, after: { plan_code: fields.plan_code, paddle_status: status } });
    } else {
      const { before, after } = await replaceActive(db, groupId,
        { ...fields, source: "paddle", paddle_subscription_id: subId, billing_ref: subId },
        { reason: active?.is_trial ? "trial_converted" : "paid" });
      await audit(db, { ...SYSTEM, groupId, action: "billing.paddle_start", targetType: "subscription", targetId: after.id,
        before: before ? { plan_code: before.plan_code, source: before.source } : null, after: { plan_code: fields.plan_code, paddle_status: status } });
    }
    return record("applied", groupId, subId, status);
  }

  // canceled, paused (or anything else not entitled): this plan ends, if it
  // is one of the group's current ones (a base plan falls back to free).
  if (mine) {
    await db.query(`update subscription set paddle_status = $2, paddle_updated_at = $3 where id = $1`, [mine.id, status, updatedAt.toISOString()]);
    const after = await endActive(db, mine, { endStatus: "cancelled", reason: `paddle_${status}` });
    await audit(db, { ...SYSTEM, groupId, action: "billing.paddle_end", targetType: "subscription", targetId: after?.id ?? mine.id,
      before: { plan_code: mine.plan_code, paddle_status: mine.paddle_status }, after: { plan_code: after?.plan_code ?? null, paddle_status: status } });
    return record("applied", groupId, subId, status);
  }
  await db.query(`update subscription set paddle_status = $2, paddle_updated_at = $3 where paddle_subscription_id = $1`,
    [subId, status, updatedAt.toISOString()]);
  return record("ignored", groupId, subId, `${status}; not the group's current subscription`);
}
