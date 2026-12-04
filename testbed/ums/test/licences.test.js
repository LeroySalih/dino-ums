// Teacher plans and school licences, against a throwaway *_test database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const billing = await import("../src/billing.js");
const lic = await import("../src/licences.js");

let n = 0;
const calls = [];
const api = async (method, path, body) => { calls.push({ method, path, body }); return {}; };

async function account() {
  return (await pool.query(`insert into account (keycloak_sub, email) values ($1,$2) returning id`, [randomUUID(), `l${++n}@example.test`])).rows[0].id;
}
async function school() {
  const g = (await pool.query(`insert into "group" (kind, name, country_code) values ('school', $1, 'SA') returning id`, [`School ${++n}`])).rows[0].id;
  const s = (await pool.query(`insert into school (group_id, name, short_code, country_code) values ($1,$2,$3,'SA') returning id`, [g, `S${n}`, `ls-${n}-${Date.now()}`])).rows[0].id;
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
  data: { id: sub, status: "active", customer_id: "ctm_l", custom_data: groupId ? { ums_group_id: groupId } : null,
    items: [{ price: { id: `pri_lic_${plan}` } }], updated_at: new Date(Date.now() + calls.length).toISOString(),
    current_billing_period: { ends_at: new Date(Date.now() + 30 * 864e5).toISOString() }, ...extra },
});
const apply = (e) => tx((db) => billing.applyPaddleEvent(db, e));
const sync = () => lic.syncLicencePauses(pool, { api });

before(async () => {
  await migrate({ reset: true, log: () => {} });
  for (const p of ["starter", "pro", "advanced", "school"]) {
    await pool.query(`insert into plan_price (paddle_price_id, plan_code) values ($1,$2)`, [`pri_lic_${p}`, p]);
  }
});
after(() => pool.end());

test("teachers in one school can each have their own plan", async () => {
  const sch = await school();
  const a = await account(), b = await account();
  const pa = await teach(a, sch), pb = await teach(b, sch);
  const soloA = await tx((db) => lic.ensureSoloGroup(db, a, { given: "A" }));
  await apply(evt("subscription.created", soloA, `sub_a_${n}`, "pro"));
  assert.equal((await lic.personEntitlements(pool, pa)).plan.plan_code, "pro");
  assert.equal((await lic.personEntitlements(pool, pa)).plan.source, "personal");
  assert.equal((await lic.personEntitlements(pool, pb)).plan.plan_code, "free");
});

test("a school licence pauses covered teachers' plans, covers their own classes, and resumes when it ends", async () => {
  calls.length = 0;
  const sch = await school();
  const a = await account();
  const pa = await teach(a, sch);
  const soloA = await tx((db) => lic.ensureSoloGroup(db, a, { given: "A" }));
  const subA = `sub_t_${n}`;
  await apply(evt("subscription.created", soloA, subA, "starter"));

  // School buys Advanced.
  await apply(evt("subscription.created", sch.groupId, `sub_s_${n}`, "advanced"));
  let r = await sync();
  assert.equal(r.paused, 1);
  assert.deepEqual(calls.at(-1), { method: "POST", path: `/subscriptions/${subA}/pause`, body: { effective_from: "next_billing_period" } });
  assert.equal((await sync()).paused, 0, "asked once only");

  // Paddle pauses at period end: teacher's own group drops to free, but the licence follows them there.
  await apply(evt("subscription.paused", null, subA, "starter", { status: "paused" }));
  const soloPerson = (await pool.query(`select id from person where group_id = $1`, [soloA])).rows[0].id;
  let ent = await lic.personEntitlements(pool, soloPerson);
  assert.equal(ent.plan.plan_code, "advanced");
  assert.equal(ent.plan.source, "school_licence");
  assert.equal(ent.personal.paused_for_school_licence, true);
  assert.equal((await lic.personEntitlements(pool, pa)).plan.plan_code, "advanced");

  // Licence ends (cancelled in Paddle): teacher's plan resumes.
  await apply(evt("subscription.canceled", null, `sub_s_${n}`, "advanced", { status: "canceled" }));
  r = await sync();
  assert.equal(r.resumed, 1);
  assert.deepEqual(calls.at(-1), { method: "POST", path: `/subscriptions/${subA}/resume`, body: { effective_from: "immediately" } });
  await apply(evt("subscription.resumed", null, subA, "starter", { status: "active" }));
  ent = await lic.personEntitlements(pool, soloPerson);
  assert.equal(ent.plan.plan_code, "starter");
  assert.equal(ent.plan.source, "personal");
});

test("a licence that ends before the pause starts calls the pause off", async () => {
  calls.length = 0;
  const sch = await school();
  const a = await account();
  await teach(a, sch);
  const solo = await tx((db) => lic.ensureSoloGroup(db, a, {}));
  const sub = `sub_c_${n}`;
  await apply(evt("subscription.created", solo, sub, "pro"));
  // An admin-granted licence (offline invoice).
  await pool.query(`update subscription set status = 'cancelled' where group_id = $1 and status = 'active'`, [sch.groupId]);
  await pool.query(`insert into subscription (group_id, plan_code, status, source) values ($1, 'school', 'active', 'admin')`, [sch.groupId]);
  assert.equal((await sync()).paused, 1);
  await pool.query(`update subscription set ends_at = now() - interval '1 second' where group_id = $1 and status = 'active'`, [sch.groupId]);
  await tx((db) => billing.expireDue(db));
  const r = await sync();
  assert.equal(r.cancelled, 1);
  assert.deepEqual(calls.at(-1), { method: "PATCH", path: `/subscriptions/${sub}`, body: { scheduled_change: null } });
});

test("a school trial is not a licence and pauses nothing", async () => {
  calls.length = 0;
  const sch = await school();
  const a = await account();
  await teach(a, sch);
  const solo = await tx((db) => lic.ensureSoloGroup(db, a, {}));
  await apply(evt("subscription.created", solo, `sub_tr_${n}`, "pro"));
  await tx((db) => billing.startTrial(db, { groupId: sch.groupId, accountId: null, capacity: "test", via: "test" }));
  assert.equal((await sync()).paused, 0);
  assert.equal(calls.length, 0);
});

test("a Paddle failure is retried on the next run", async () => {
  const sch = await school();
  const a = await account();
  await teach(a, sch);
  const solo = await tx((db) => lic.ensureSoloGroup(db, a, {}));
  await apply(evt("subscription.created", solo, `sub_f_${n}`, "pro"));
  await apply(evt("subscription.created", sch.groupId, `sub_fs_${n}`, "school"));
  const failing = async () => { throw new Error("Paddle 500"); };
  const r1 = await lic.syncLicencePauses(pool, { api: failing });
  assert.ok(r1.errors >= 1);
  assert.ok((await sync()).paused >= 1);
});
