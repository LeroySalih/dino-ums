// Billing tests against a throwaway database (dropped and rebuilt).
//   UMS_DATABASE_URL=postgres://postgres:postgres@localhost:5432/ums_test npm test
// Refuses to run against a database whose name does not end in _test.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test(\?|$)/.test(new URL(process.env.UMS_DATABASE_URL).pathname + "")) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const billing = await import("../src/billing.js");
const { checkSignature } = await import("../src/paddle.js");

let n = 0;
async function makeGroup(kind = "school", { domain = null, verified = true } = {}) {
  const acc = (await pool.query(`insert into account (keycloak_sub, email) values ($1, $2) returning id`,
    [randomUUID(), `t${++n}@example.test`])).rows[0].id;
  const g = (await pool.query(`insert into "group" (kind, name, country_code) values ($1, $2, 'SA') returning id`, [kind, `G${n}`])).rows[0].id;
  await pool.query(`insert into school (group_id, name, short_code, email_domain, country_code, verification, is_personal)
                    values ($1, $2, $3, $4, 'SA', $5, $6)`, [g, `S${n}`, `s-${n}-${Date.now()}`, domain, verified ? "verified" : "unverified", kind !== "school"]);
  await pool.query(`insert into subscription (group_id, plan_code, status, source) values ($1, 'free', 'active', 'default')`, [g]);
  return { groupId: g, accountId: acc };
}
const trial = (g) => tx((db) => billing.startTrial(db, { groupId: g.groupId, accountId: g.accountId, capacity: "test", via: "test" }));
const current = (g) => billing.currentSubscription(pool, g.groupId);
const event = (type, groupId, sub, extra = {}) => ({
  event_id: `evt_${randomUUID()}`, event_type: type, occurred_at: new Date().toISOString(),
  data: { id: sub, status: "active", customer_id: "ctm_1", custom_data: groupId ? { ums_group_id: groupId } : null,
    items: [{ price: { id: "pri_test0000000001" } }], updated_at: new Date().toISOString(),
    current_billing_period: { starts_at: new Date().toISOString(), ends_at: new Date(Date.now() + 30 * 864e5).toISOString() }, ...extra },
});
const apply = (e) => tx((db) => billing.applyPaddleEvent(db, e));

before(async () => {
  await migrate({ reset: true, log: () => {} });
  await pool.query(`insert into plan_price (paddle_price_id, plan_code, label) values ('pri_test0000000001', 'school', 'Annual')`);
});
after(() => pool.end());

test("a trial gives the paid plan for 7 days, then drops back to free", async () => {
  const g = await makeGroup();
  await trial(g);
  let s = await current(g);
  assert.equal(s.plan_code, "school");
  assert.equal(s.is_trial, true);
  assert.equal(billing.publicSub(s).trial_days_left, 7);
  const ent = await billing.entitlements(pool, g.groupId, "dino");
  assert.equal(ent.features.ai_marking, true);

  await pool.query(`update subscription set ends_at = now() - interval '1 minute' where group_id = $1 and status = 'active'`, [g.groupId]);
  s = await current(g);
  assert.equal(s.plan_code, "free");
  assert.equal(s.source, "default");
  const ended = (await pool.query(`select status, ended_reason from subscription where group_id = $1 and is_trial`, [g.groupId])).rows[0];
  assert.deepEqual(ended, { status: "expired", ended_reason: "trial_ended" });
});

test("one trial per group, even after it ends", async () => {
  const g = await makeGroup();
  await trial(g);
  await assert.rejects(trial(g), { code: "trial_active" });
  await pool.query(`update subscription set ends_at = now() - interval '1 minute' where group_id = $1 and status = 'active'`, [g.groupId]);
  await assert.rejects(trial(g), { code: "trial_used" });
});

test("one trial per verified school email domain", async () => {
  const a = await makeGroup("school", { domain: "school-a.sa", verified: true });
  const b = await makeGroup("school", { domain: "SCHOOL-A.sa", verified: true });
  await trial(a);
  await assert.rejects(trial(b), { code: "trial_used", message: /email domain/ });
  const c = await makeGroup("school", { domain: "school-b.sa" });
  await trial(c);
});

test("schools only: no trial for an unverified school, a solo teacher or a personal group", async () => {
  await assert.rejects(trial(await makeGroup("school", { verified: false })), { code: "school_not_verified" });
  await assert.rejects(trial(await makeGroup("solo_teacher")), { code: "school_billing_only" });
  await assert.rejects(trial(await makeGroup("personal")), { code: "school_billing_only" });
});

test("schools only: the billing capacity never comes from a solo teacher's own group", async () => {
  const g = await makeGroup("solo_teacher");
  const cap = await billing.billingCapacity(pool, { grp: g.groupId, caps: [{ r: "teacher", school: randomUUID() }] });
  assert.equal(cap, null);
});

test("no trial for a group that already pays", async () => {
  const g = await makeGroup();
  await apply(event("subscription.created", g.groupId, "sub_paid_1"));
  await assert.rejects(trial(g), { code: "already_paid" });
});

test("Paddle: trial converts, renews, is applied once, and cancel returns to free", async () => {
  const g = await makeGroup();
  await trial(g);
  const created = event("subscription.created", g.groupId, "sub_conv_1");
  assert.equal((await apply(created)).outcome, "applied");
  assert.equal((await apply(created)).outcome, "duplicate");
  let s = await current(g);
  assert.equal(s.source, "paddle");
  assert.equal(s.is_trial, false);
  assert.equal(s.paddle_status, "active");
  assert.ok(new Date(s.ends_at) > new Date(Date.now() + 40 * 864e5), "ends_at = period end + grace");
  const conv = (await pool.query(`select ended_reason from subscription where group_id = $1 and is_trial`, [g.groupId])).rows[0];
  assert.equal(conv.ended_reason, "trial_converted");

  // Renewal: no custom_data needed, found by subscription id; same row updated.
  const renew = event("subscription.updated", null, "sub_conv_1", { status: "past_due" });
  assert.equal((await apply(renew)).outcome, "applied");
  const s2 = await current(g);
  assert.equal(s2.id, s.id);
  assert.equal(s2.paddle_status, "past_due");
  assert.equal(s2.plan_code, "school");

  // An older event arriving late changes nothing.
  const old = event("subscription.updated", null, "sub_conv_1", { status: "active", updated_at: new Date(Date.now() - 864e5).toISOString() });
  assert.equal((await apply(old)).outcome, "stale");

  const cancel = event("subscription.canceled", null, "sub_conv_1", { status: "canceled" });
  assert.equal((await apply(cancel)).outcome, "applied");
  s = await current(g);
  assert.equal(s.plan_code, "free");
  const audits = (await pool.query(`select action from audit_log where group_id = $1 order by id`, [g.groupId])).rows.map((r) => r.action);
  assert.deepEqual(audits, ["billing.trial_start", "billing.paddle_start", "billing.paddle_update", "billing.paddle_end"]);
});

test("Paddle: unknown group, unknown price and non-subscription events are recorded, not applied", async () => {
  assert.equal((await apply(event("subscription.created", randomUUID(), "sub_x"))).outcome, "unmatched");
  const g = await makeGroup();
  assert.equal((await apply(event("subscription.created", g.groupId, "sub_y", { items: [{ price: { id: "pri_nope" } }] }))).outcome, "unmatched");
  assert.equal((await apply({ event_id: "evt_t1", event_type: "transaction.completed", data: {} })).outcome, "ignored");
  assert.equal((await current(g)).plan_code, "free");
  const rows = (await pool.query(`select outcome from paddle_event where event_id = 'evt_t1'`)).rows;
  assert.equal(rows[0].outcome, "ignored");
});

test("a paid plan lapses if Paddle goes quiet past period end + grace", async () => {
  const g = await makeGroup();
  await apply(event("subscription.created", g.groupId, "sub_quiet"));
  await pool.query(`update subscription set ends_at = now() - interval '1 second' where group_id = $1 and status = 'active'`, [g.groupId]);
  const s = await current(g);
  assert.equal(s.plan_code, "free");
  const r = (await pool.query(`select ended_reason from subscription where paddle_subscription_id = 'sub_quiet'`)).rows[0];
  assert.equal(r.ended_reason, "paid_period_lapsed");
});

test("Paddle-Signature check", () => {
  const secret = "pdl_ntfset_test_secret";
  const body = Buffer.from('{"event_id":"evt_1"}');
  const ts = Math.floor(Date.now() / 1000);
  const h1 = createHmac("sha256", secret).update(`${ts}:${body}`).digest("hex");
  assert.equal(checkSignature(`ts=${ts};h1=${h1}`, body, secret), null);
  assert.equal(checkSignature(`ts=${ts};h1=${"0".repeat(64)};h1=${h1}`, body, secret), null, "rotation: any h1 may match");
  assert.match(checkSignature(`ts=${ts};h1=${h1}`, Buffer.from('{"event_id":"evt_2"}'), secret), /does not match/);
  assert.match(checkSignature(`ts=${ts - 3600};h1=${h1}`, body, secret), /tolerance/);
  assert.match(checkSignature(undefined, body, secret), /no Paddle-Signature/);
  assert.match(checkSignature("h1=abc", body, secret), /malformed/);
});
