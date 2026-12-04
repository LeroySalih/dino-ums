// Teacher plans and school licences (docs/design/07-billing.md, "Teacher plans
// and school licences").
//
// - A teacher's personal plan is the subscription of their solo_teacher group
//   (bought or trialled there, like any group's plan).
// - A school licence is a paid, non-trial subscription (Paddle or admin) on a
//   school or organisation group. It covers every active teacher there.
// - While a teacher is covered, their personal Paddle subscription is paused
//   at the end of the period they have paid for, and the licence's features
//   follow them, including into their own solo classes (Leroy, Dec 4, 2026).
// - When no licence covers them any more, the pause is called off (if it has
//   not started yet) or the subscription resumed.
import { paddleApi } from "./paddle.js";
import { audit } from "./people.js";

const LICENCE = `s.status = 'active' and not s.is_trial and s.source in ('paddle','admin') and p.tier = 'paid'
                 and g.kind in ('school','organisation') and g.status = 'active'`;
const SYSTEM = { capacity: "system", via: "ums-billing" };

/**
 * Paid school licences that cover this account as a teacher, best first.
 * Plans are per app: only a licence in the same scope ("*" or an app code)
 * covers, and pauses, a teacher's personal plan.
 */
export async function coveringLicences(db, accountId, scope = "*") {
  return (await db.query(
    `select distinct g.id as group_id, s.plan_code, p.name as plan_name, p.rank, s.starts_at
       from person pe
       join membership m on m.person_id = pe.id and m.role = 'teacher' and m.status = 'active'
       join "group" g on g.id = pe.group_id
       join subscription s on s.group_id = g.id
       join plan p on p.code = s.plan_code
      where pe.account_id = $1 and pe.status = 'active' and s.scope = $2 and ${LICENCE}
      order by p.rank desc, s.starts_at`, [accountId, scope])).rows;
}

/** The account's own solo teacher group, if it has one. */
export async function soloGroup(db, accountId) {
  return (await db.query(
    `select g.id from "group" g join person pe on pe.group_id = g.id
      where g.kind = 'solo_teacher' and g.status = 'active' and pe.account_id = $1 and pe.status = 'active'
      order by g.created_at limit 1`, [accountId])).rows[0]?.id ?? null;
}

/**
 * Creates the account's solo teacher group (with its hidden personal school
 * and the teacher's person in it) on the default plan, or returns the
 * existing one. Used when a teacher at a school buys or trials a personal plan.
 */
export async function ensureSoloGroup(db, accountId, { given, family, country = "SA" } = {}) {
  const found = await soloGroup(db, accountId);
  if (found) return found;
  const g = (await db.query(`insert into "group" (kind, name, country_code, created_by_account) values ('solo_teacher', 'Solo teacher', $1, $2) returning id`,
    [country, accountId])).rows[0].id;
  const school = (await db.query(
    `insert into school (group_id, name, short_code, is_personal, country_code) values ($1, 'Personal school', $2, true, $3) returning id`,
    [g, `solo-${g.slice(0, 8)}`, country])).rows[0].id;
  const pe = (await db.query(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,$3,$4) returning id`,
    [accountId, g, given ?? null, family ?? null])).rows[0].id;
  await db.query(`insert into membership (person_id, school_id, role, status, started_at) values ($1, $2, 'teacher', 'active', now())`, [pe, school]);
  await db.query(`insert into group_role (person_id, role) values ($1, 'owner')`, [pe]);
  await db.query(`insert into subscription (group_id, plan_code, status, source)
                  select $1, code, 'active', 'default' from plan where is_default and active limit 1`, [g]);
  return g;
}

async function planOf(db, groupId, scope = "*") {
  return (await db.query(
    `select s.scope, s.plan_code, p.name as plan_name, p.tier, p.rank, s.source, s.is_trial, s.ends_at, s.starts_at, s.paddle_subscription_id
       from subscription s join plan p on p.code = s.plan_code
      where s.group_id = $1 and s.status = 'active' and s.scope = $2`, [groupId, scope])).rows[0] ?? null;
}

/**
 * The teacher's personal plan: their solo group's plan, or, while that is
 * paused for a school licence, the best licence covering them.
 */
export async function personalPlan(db, accountId, scope = "*") {
  const solo = await soloGroup(db, accountId);
  const own = solo ? await planOf(db, solo, scope) : null;
  const pause = (await db.query(
    `select state, plan_code, covering_group_id from licence_pause
      where account_id = $1 and scope = $2 and state in ('pause_scheduled','paused')
      order by requested_at desc limit 1`, [accountId, scope])).rows[0] ?? null;
  const licences = pause ? await coveringLicences(db, accountId, scope) : [];
  let best = own && own.tier === "paid" ? { ...own, via: "personal", group_id: solo } : null;
  if (licences[0] && (!best || licences[0].rank > best.rank)) best = { ...licences[0], via: "school_licence" };
  return { solo_group_id: solo, own, paused: pause?.state ?? null, best };
}

async function bestInScope(db, pe, scope) {
  const group = await planOf(db, pe.group_id, scope);
  let best = group ? { ...group, via: pe.kind === "solo_teacher" ? "personal" : "group", group_id: pe.group_id } : null;
  let personal = null;
  if (pe.is_teacher || pe.kind === "solo_teacher") {
    personal = await personalPlan(db, pe.account_id, scope);
    if (personal.best && (!best || personal.best.rank > best.rank)) best = personal.best;
  }
  return { group_plan: group, personal, best };
}

/**
 * What one person (a context token's subject) gets: the best of their group's
 * plan and, for a teacher, their personal plan. `source` says which. For an
 * app, plans for that app win; the base ("*") plans apply only when the
 * person has none for it.
 */
export async function effectivePlan(db, personId, appCode = null) {
  const pe = (await db.query(
    `select pe.account_id, pe.group_id, g.kind,
            exists (select 1 from membership m where m.person_id = pe.id and m.role = 'teacher' and m.status = 'active') as is_teacher
       from person pe join "group" g on g.id = pe.group_id where pe.id = $1`, [personId])).rows[0];
  if (!pe) return null;
  const forApp = appCode ? await bestInScope(db, pe, appCode) : null;
  const r = forApp?.best ? forApp : await bestInScope(db, pe, "*");
  return { group_id: pe.group_id, ...r };
}

/** Features of the effective plan for one person, as the apps want them. */
export async function personEntitlements(db, personId, appCode = null) {
  const e = await effectivePlan(db, personId, appCode);
  if (!e?.best) return { plan: null, features: {} };
  const rows = (await db.query(
    `select app_code, feature_key, value from plan_feature where plan_code = $1 and ($2::text is null or app_code = $2)`,
    [e.best.plan_code, appCode])).rows;
  const features = {};
  for (const r of rows) features[appCode ? r.feature_key : `${r.app_code}.${r.feature_key}`] = r.value;
  return {
    plan: { app: e.best.scope === "*" ? null : e.best.scope, plan_code: e.best.plan_code, plan_name: e.best.plan_name, source: e.best.via, is_trial: Boolean(e.best.is_trial) },
    group_plan_code: e.group_plan?.plan_code ?? null,
    personal: e.personal ? { plan_code: e.personal.own?.plan_code ?? null, paused_for_school_licence: Boolean(e.personal.paused) } : null,
    features,
  };
}

/** Newest change to anything this person's plan depends on (the token's `ent`). */
export async function entVersion(db, personId) {
  const pe = (await db.query(`select account_id, group_id from person where id = $1`, [personId])).rows[0];
  if (!pe) return new Date(0).toISOString();
  const r = (await db.query(
    `select greatest(
        (select max(s.starts_at) from subscription s where s.status = 'active' and (s.group_id = $1 or s.group_id in
           (select pe2.group_id from person pe2 where pe2.account_id = $2 and pe2.status = 'active'))),
        (select max(updated_at) from licence_pause where account_id = $2)) as v`, [pe.group_id, pe.account_id])).rows[0].v;
  return new Date(r ?? 0).toISOString();
}

// --- keeping Paddle in step ----------------------------------------------------

/**
 * Pauses covered teachers' personal Paddle subscriptions and calls off or
 * resumes pauses that are no longer covered. Paddle calls are made one by
 * one; a failure is kept in last_error and tried again on the next run.
 * Returns counts. `api` is replaceable for tests.
 */
export async function syncLicencePauses(db, { api = paddleApi } = {}) {
  const out = { paused: 0, cancelled: 0, resumed: 0, errors: 0 };

  // 1. Covered teachers whose own Paddle subscription is live and not yet paused.
  const toPause = (await db.query(
    `select distinct on (s.paddle_subscription_id) pe.account_id, g.id as teacher_group_id, s.paddle_subscription_id, s.plan_code, s.scope,
            lic.group_id as covering_group_id
       from "group" g
       join person pe on pe.group_id = g.id and pe.status = 'active'
       join subscription s on s.group_id = g.id and s.status = 'active' and s.source = 'paddle'
                           and s.paddle_status in ('active','trialing','past_due')
       join lateral (
         select g2.id as group_id, p2.rank from person pe2
           join membership m2 on m2.person_id = pe2.id and m2.role = 'teacher' and m2.status = 'active'
           join "group" g2 on g2.id = pe2.group_id
           join subscription s2 on s2.group_id = g2.id
           join plan p2 on p2.code = s2.plan_code
          where pe2.account_id = pe.account_id and pe2.status = 'active'
            and s2.status = 'active' and s2.scope = s.scope and not s2.is_trial and s2.source in ('paddle','admin') and p2.tier = 'paid'
            and g2.kind in ('school','organisation') and g2.status = 'active'
          order by p2.rank desc limit 1) lic on true
      where g.kind = 'solo_teacher' and g.status = 'active'
        and not exists (select 1 from licence_pause lp where lp.paddle_subscription_id = s.paddle_subscription_id
                          and lp.state in ('pause_scheduled','paused'))
      order by s.paddle_subscription_id`)).rows;
  for (const t of toPause) {
    try {
      await api("POST", `/subscriptions/${t.paddle_subscription_id}/pause`, { effective_from: "next_billing_period" });
      await db.query(
        `insert into licence_pause (account_id, teacher_group_id, paddle_subscription_id, covering_group_id, state, plan_code, scope)
         values ($1,$2,$3,$4,'pause_scheduled',$5,$6)`,
        [t.account_id, t.teacher_group_id, t.paddle_subscription_id, t.covering_group_id, t.plan_code, t.scope]);
      await audit(db, { ...SYSTEM, groupId: t.teacher_group_id, action: "billing.licence_pause",
        after: { paddle_subscription_id: t.paddle_subscription_id, covering_group_id: t.covering_group_id } });
      out.paused++;
    } catch (e) {
      out.errors++;
      console.error(`[billing] pause ${t.paddle_subscription_id}: ${e.message}`);
    }
  }

  // 2. Pauses whose teacher is no longer covered.
  const live = (await db.query(`select * from licence_pause where state in ('pause_scheduled','paused')`)).rows;
  for (const p of live) {
    if ((await coveringLicences(db, p.account_id, p.scope)).length) continue;
    try {
      if (p.state === "pause_scheduled") {
        await api("PATCH", `/subscriptions/${p.paddle_subscription_id}`, { scheduled_change: null });
        await db.query(`update licence_pause set state = 'cancelled', updated_at = now(), last_error = null where id = $1`, [p.id]);
        out.cancelled++;
      } else {
        await api("POST", `/subscriptions/${p.paddle_subscription_id}/resume`, { effective_from: "immediately" });
        await db.query(`update licence_pause set state = 'resumed', updated_at = now(), last_error = null where id = $1`, [p.id]);
        out.resumed++;
      }
      await audit(db, { ...SYSTEM, groupId: p.teacher_group_id, action: `billing.licence_${p.state === "pause_scheduled" ? "pause_cancel" : "resume"}`,
        after: { paddle_subscription_id: p.paddle_subscription_id } });
    } catch (e) {
      out.errors++;
      await db.query(`update licence_pause set last_error = $2, updated_at = now() where id = $1`, [p.id, e.message.slice(0, 500)]);
    }
  }
  return out;
}

/** Keeps licence_pause in step with what Paddle reports for a subscription. */
export async function notePaddleStatus(db, paddleSubscriptionId, status) {
  if (status === "paused") {
    await db.query(`update licence_pause set state = 'paused', updated_at = now()
                     where paddle_subscription_id = $1 and state = 'pause_scheduled'`, [paddleSubscriptionId]);
  } else if (status === "canceled") {
    await db.query(`update licence_pause set state = 'ended', updated_at = now()
                     where paddle_subscription_id = $1 and state in ('pause_scheduled','paused')`, [paddleSubscriptionId]);
  }
}
