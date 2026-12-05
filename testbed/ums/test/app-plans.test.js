// Plans per app (the Materials Shop plans), against a throwaway *_test database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const billing = await import("../src/billing.js");
const lic = await import("../src/licences.js");

const APP = "material-shop";
const TEACHER = "materials-shop-teacher-paid";
const SCHOOL = "materials-shop-school";
let n = 0;

async function account() {
  return (await pool.query(`insert into account (keycloak_sub, email) values ($1,$2) returning id`, [randomUUID(), `a${++n}@example.test`])).rows[0].id;
}
async function school() {
  const g = (await pool.query(`insert into "group" (kind, name, country_code) values ('school', $1, 'SA') returning id`, [`App school ${++n}`])).rows[0].id;
  const s = (await pool.query(`insert into school (group_id, name, short_code, country_code, verification) values ($1,$2,$3,'SA','verified') returning id`, [g, `S${n}`, `ap-${n}-${Date.now()}`])).rows[0].id;
  await pool.query(`insert into subscription (group_id, plan_code, status, source) values ($1,'free','active','default')`, [g]);
  return { groupId: g, schoolId: s };
}
async function teach(accountId, sch) {
  const pe = (await pool.query(`insert into person (account_id, group_id, given_name) values ($1,$2,'T') returning id`, [accountId, sch.groupId])).rows[0].id;
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'teacher','active')`, [pe, sch.schoolId]);
  return pe;
}
const evt = (type, groupId, sub, plan, extra = {}) => ({
  event_id: `evt_${randomUUID()}`, event_type: type, occurred_at: new Date().toISOString(),
  data: { id: sub, status: "active", customer_id: "ctm_a", custom_data: groupId ? { ums_group_id: groupId } : null,
    items: [{ price: { id: `pri_app_${plan}` } }], updated_at: new Date(Date.now() + ++n).toISOString(),
    current_billing_period: { ends_at: new Date(Date.now() + 365 * 864e5).toISOString() }, ...extra },
});
const apply = (e) => tx((db) => billing.applyPaddleEvent(db, e));
const active = async (groupId) => Object.fromEntries((await billing.activeSubscriptions(pool, groupId)).map((s) => [s.scope, s.plan_code]));

before(async () => {
  await migrate({ reset: true, log: () => {} });
  for (const p of [TEACHER, SCHOOL, "school"]) {
    await pool.query(`insert into plan_price (paddle_price_id, plan_code) values ($1,$2)`, [`pri_app_${price(p)}`, p]);
  }
});
after(() => pool.end());

const price = (p) => p.replace(/-/g, "_");

test("old plans and the per-teacher plan are retired; the Materials School Licence exists", async () => {
  const plans = Object.fromEntries((await pool.query(`select code, active, app_code from plan`)).rows.map((p) => [p.code, p]));
  for (const p of ["starter", "pro", "advanced", TEACHER]) assert.equal(plans[p].active, false);
  assert.equal(plans[SCHOOL].active, true);
  assert.equal(plans[TEACHER].app_code, APP);
  assert.equal(plans[SCHOOL].app_code, APP);
  assert.equal(plans.free.app_code, null);
});

test("a Materials plan sits beside the base plan and only changes that app", async () => {
  const sch = await school();
  const free = await billing.entitlements(pool, sch.groupId, APP);
  assert.equal(free.features.max_classes, 1);
  assert.equal(free.features.pupil_history, false);

  await apply(evt("subscription.created", sch.groupId, `sub_m_${n}`, price(SCHOOL)));
  assert.deepEqual(await active(sch.groupId), { "*": "free", [APP]: SCHOOL });
  const ent = await billing.entitlements(pool, sch.groupId, APP);
  assert.equal(ent.subscription.plan_code, SCHOOL);
  assert.equal(ent.subscription.app, APP);
  assert.equal(ent.features.max_classes, 20);
  assert.equal(ent.features.shared_results, true);
  assert.equal((await billing.entitlements(pool, sch.groupId, "dino")).subscription.plan_code, "free", "other apps unchanged");
});

test("cancelling a Materials plan ends only that app's plan", async () => {
  const sch = await school();
  const sub = `sub_c_${n}`;
  await apply(evt("subscription.created", sch.groupId, sub, price(SCHOOL)));
  await apply(evt("subscription.canceled", null, sub, price(SCHOOL), { status: "canceled" }));
  assert.deepEqual(await active(sch.groupId), { "*": "free" });
  assert.equal((await billing.entitlements(pool, sch.groupId, APP)).features.max_classes, 1);
});

test("a Materials trial ends back to the Teacher Free features, base plan untouched", async () => {
  const sch = await school();
  await tx((db) => billing.startTrial(db, { groupId: sch.groupId, accountId: null, capacity: "test", via: "test", planCode: SCHOOL }));
  assert.deepEqual(await active(sch.groupId), { "*": "free", [APP]: SCHOOL });
  assert.equal((await billing.planForApp(pool, sch.groupId, APP)).is_trial, true);
  await assert.rejects(tx((db) => billing.startTrial(db, { groupId: sch.groupId, accountId: null, capacity: "test", via: "test", planCode: TEACHER })),
    { code: "bad_request" }, "the Teacher plan can't be trialled any more");

  await pool.query(`update subscription set ends_at = now() - interval '1 minute' where group_id = $1 and scope = $2 and status = 'active'`, [sch.groupId, APP]);
  assert.deepEqual(await active(sch.groupId), { "*": "free" });
  const ended = (await pool.query(`select status, ended_reason from subscription where group_id = $1 and scope = $2`, [sch.groupId, APP])).rows[0];
  assert.deepEqual(ended, { status: "expired", ended_reason: "trial_ended" });
});

test("a teacher gets their school's Materials licence; there is no personal plan", async () => {
  const sch = await school();
  const pa = await teach(await account(), sch);
  let ent = await lic.personEntitlements(pool, pa, APP);
  assert.equal(ent.plan.plan_code, "free");
  assert.equal(ent.features.max_classes, 1);
  await apply(evt("subscription.created", sch.groupId, `sub_s_${n}`, price(SCHOOL)));
  ent = await lic.personEntitlements(pool, pa, APP);
  assert.deepEqual(ent.plan, { app: APP, plan_code: SCHOOL, plan_name: "School Licence", source: "group", is_trial: false });
  assert.equal(ent.features.max_classes, 20);
  assert.equal(ent.personal, undefined);
  assert.equal((await lic.personEntitlements(pool, pa, "dino")).plan.plan_code, "free", "other apps unchanged");
});

test("the base School plan (All apps) gives the Materials Shop the School Licence features", async () => {
  const sch = await school();
  await pool.query(`update subscription set status = 'cancelled', ends_at = now() where group_id = $1 and scope = '*'`, [sch.groupId]);
  await pool.query(`insert into subscription (group_id, plan_code, status, source) values ($1,'school','active','admin')`, [sch.groupId]);
  const ent = await billing.entitlements(pool, sch.groupId, APP);
  assert.equal(ent.subscription.plan_code, "school");
  const want = (await billing.entitlements(pool, sch.groupId, "dino")).features;
  assert.equal(want.ai_marking, true, "DINO features unchanged");
  const lic = Object.fromEntries((await pool.query(
    `select feature_key, value from plan_feature where plan_code = $1 and app_code = $2`, [SCHOOL, APP])).rows.map((r) => [r.feature_key, r.value]));
  assert.deepEqual(ent.features, lic);
  assert.equal(ent.features.max_classes_scope, "school");
});
