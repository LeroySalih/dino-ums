// What one person gets from their school's plan (docs/design/07-billing.md).
//
// Schools only (Leroy, Dec 5, 2026): a plan belongs to a school group, bought
// or trialled there, and covers everyone in it. There are no personal teacher
// plans any more, so nothing is paused or resumed in Paddle for a teacher.
import { entitlements } from "./billing.js";

/** Features of the person's group plan, as the apps want them. */
export async function personEntitlements(db, personId, appCode = null) {
  const pe = (await db.query(`select group_id from person where id = $1`, [personId])).rows[0];
  if (!pe) return { plan: null, features: {} };
  const e = await entitlements(db, pe.group_id, appCode);
  const s = e.subscription;
  return {
    plan: s ? { app: s.app, plan_code: s.plan_code, plan_name: s.plan_name, source: "group", is_trial: Boolean(s.is_trial) } : null,
    group_plan_code: s?.plan_code ?? null,
    features: e.features,
  };
}

/** Newest change to the person's group plan (the context token's `ent`). */
export async function entVersion(db, personId) {
  const r = (await db.query(
    `select max(s.starts_at) as v from subscription s join person pe on pe.group_id = s.group_id
      where pe.id = $1 and s.status = 'active'`, [personId])).rows[0];
  return new Date(r?.v ?? 0).toISOString();
}
