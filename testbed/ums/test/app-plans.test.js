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
const calls = [];
const api = async (method, path, body) => { calls.push({ method, path, body }); return {}; };

async function account() {
  return (await pool.query(`insert into account (keycloak_sub, email) values ($1,$2) returning id`, [randomUUID(), `a${++n}@example.test`])).rows[0].id;
}
async function school() {
  const g = (await pool.query(`insert into "group" (kind, name, country_code) values ('school', $1, 'SA') returning id`, [`App school ${++n}`])).rows[0].id;
  const s = (await pool.query(`insert into school (group_id, name, short_code, country_code) values ($1,$2,$3,'SA') returning id`, [g, `S${n}`, `ap-${n}-${Date.now()}`])).rows[0].id;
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

test("old plans are retired and the Materials plans exist", async () => {
  const plans = Object.fromEntries((await pool.query(`select code, active, app_code from plan`)).rows.map((p) => [p.code, p]));
  for (const p of ["starter", "pro", "advanced"]) assert.equal(plans[p].active, false);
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
  await apply(evt("subscription.created", sch.groupId, sub, price(TEACHER)));
  await apply(evt("subscription.canceled", null, sub, price(TEACHER), { status: "canceled" }));
  assert.deepEqual(await active(sch.groupId), { "*": "free" });
  assert.equal((await billing.entitlements(pool, sch.groupId, APP)).features.max_classes, 1);
});

test("a Materials trial ends back to the Teacher Free features, base plan untouched", async () => {
  const sch = await school();
  await tx((db) => billing.startTrial(db, { groupId: sch.groupId, accountId: null, capacity: "test", via: "test", planCode: SCHOOL }));
  assert.deepEqual(await active(sch.groupId), { "*": "free", [APP]: SCHOOL });
  assert.equal((await billing.planForApp(pool, sch.groupId, APP)).is_trial, true);
  await assert.rejects(tx((db) => billing.startTrial(db, { groupId: sch.groupId, accountId: null, capacity: "test", via: "test", planCode: TEACHER })),
    (e) => e.status === 409);

  await pool.query(`update subscription set ends_at = now() - interval '1 minute' where group_id = $1 and scope = $2 and status = 'active'`, [sch.groupId, APP]);
  assert.deepEqual(await active(sch.groupId), { "*": "free" });
  const ended = (await pool.query(`select status, ended_reason from subscription where group_id = $1 and scope = $2`, [sch.groupId, APP])).rows[0];
  assert.deepEqual(ended, { status: "expired", ended_reason: "trial_ended" });
});

test("a Materials school licence pauses only Materials teacher plans", async () => {
  calls.length = 0;
  const sch = await school();
  const a = await account();
  const pa = await teach(a, sch);
  const soloA = await tx((db) => lic.ensureSoloGroup(db, a, { given: "A" }));
  const subA = `sub_t_${n}`;
  await apply(evt("subscription.created", soloA, subA, price(TEACHER)));
  let ent = await lic.personEntitlements(pool, pa, APP);
  assert.equal(ent.plan.plan_code, TEACHER);
  assert.equal(ent.plan.source, "personal");
  assert.equal(ent.features.max_classes, 5);

  // A licence for another app (the base School plan, set by the admin) is not a Materials licence.
  await pool.query(`update subscription set status = 'cancelled', ends_at = now() where group_id = $1 and scope = '*' and status = 'active'`, [sch.groupId]);
  await pool.query(`insert into subscription (group_id, plan_code, status, source) values ($1,'school','active','admin')`, [sch.groupId]);
  assert.equal((await lic.syncLicencePauses(pool, { api })).paused, 0);
  assert.equal((await lic.personEntitlements(pool, pa, APP)).plan.plan_code, TEACHER, "Materials plan wins for Materials");

  // The school buys the Materials licence: the teacher's Materials plan is paused.
  await apply(evt("subscription.created", sch.groupId, `sub_s_${n}`, price(SCHOOL)));
  assert.equal((await lic.syncLicencePauses(pool, { api })).paused, 1);
  assert.deepEqual(calls.at(-1), { method: "POST", path: `/subscriptions/${subA}/pause`, body: { effective_from: "next_billing_period" } });
  await apply(evt("subscription.paused", null, subA, price(TEACHER), { status: "paused" }));
  const soloPerson = (await pool.query(`select id from person where group_id = $1`, [soloA])).rows[0].id;
  ent = await lic.personEntitlements(pool, soloPerson, APP);
  assert.equal(ent.plan.plan_code, SCHOOL);
  assert.equal(ent.plan.source, "school_licence");
  assert.equal(ent.features.max_classes, 20);
});
