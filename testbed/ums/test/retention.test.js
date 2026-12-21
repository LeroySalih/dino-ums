// After a school's data agreement ends: 12 months read-only, then deleted
// (src/retention.js). A paid plan ending alone changes nothing about the data.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const ag = await import("../src/agreements.js");
const rt = await import("../src/retention.js");
const { expireDue } = await import("../src/billing.js");

let n = 0;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const count = async (sql, p) => (await one(sql, p)).n;

/** A school group with an admin, a pupil in a class, activity, and an agreement that ended `endedAgo` ago. */
async function endedSchool(endedAgo = "13 months") {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'SA') returning id`, [`Rt ${++n}`])).id;
  const s = (await one(`insert into school (group_id, name, short_code, country_code, verification) values ($1,$2,$3,'SA','verified') returning id`,
    [g, `Rt ${n}`, `rt-${n}-${Date.now()}`])).id;
  await pool.query(`insert into subscription (group_id, plan_code, status, source) values ($1,'free','active','default')`, [g]);
  const c = (await one(`insert into class (school_id, group_id, name) values ($1,$2,'7A') returning id`, [s, g])).id;
  const mk = async (role, accountId = null) => {
    accountId ??= (await one(`insert into account (keycloak_sub, email) values ($1,$2) returning id`, [randomUUID(), `rt${++n}-${Date.now()}@example.test`])).id;
    const p = (await one(`insert into person (account_id, group_id, given_name) values ($1,$2,'X') returning id`, [accountId, g])).id;
    await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,$3,'active')`, [p, s, role]);
    if (role === "pupil") await pool.query(`insert into class_member (class_id, person_id, role) values ($1,$2,'pupil')`, [c, p]);
    return { accountId, personId: p };
  };
  const admin = await mk("school_admin");
  const pupil = await mk("pupil");
  await pool.query(`insert into activity_event (app_code, idempotency_key, group_id, person_id, event_type, occurred_at) values ('dino',$1,$2,$3,'login',now())`,
    [randomUUID(), g, pupil.personId]);
  await pool.query(`insert into school_app (school_id, app_code) values ($1,'dino')`, [s]);
  await pool.query(`insert into school_agreement (group_id, version, method, signer_person_id, signer_name, signer_role, signed_at, starts_at, ended_at)
                    values ($1,'v1','recorded',$2,'X Y','Principal', now() - interval '3 years', now() - interval '3 years', now() - $3::interval)`,
    [g, admin.personId, endedAgo]);
  return { groupId: g, schoolId: s, admin, pupil };
}

before(async () => { await migrate({ log: () => {} }); });
after(async () => { await pool.end(); });

test("still in the 12 read-only months: nothing is deleted", async () => {
  const t = await endedSchool("11 months");
  assert.equal((await ag.agreementState(pool, t.groupId)).state, "read_only");
  const plan = await tx((db) => rt.planRetention(db));
  assert.ok(!plan.some((p) => p.group_id === t.groupId));
});

test("past 12 months: the group and its people go, the audit log stays, shared logins stay", async () => {
  const t = await endedSchool();
  // The admin also works at another school: their login stays.
  const other = (await one(`insert into "group" (kind, name, country_code) values ('school','Other','SA') returning id`)).id;
  await pool.query(`insert into person (account_id, group_id, given_name) values ($1,$2,'X')`, [t.admin.accountId, other]);

  const plan = (await tx((db) => rt.planRetention(db))).find((p) => p.group_id === t.groupId);
  assert.ok(plan);
  assert.equal(plan.people, 2);
  assert.deepEqual(plan.logins_deleted, [t.pupil.accountId]);
  assert.ok(await one(`select 1 as x from "group" where id = $1`, [t.groupId]), "preview changed nothing");

  const deleted = [];
  const done = await rt.runRetention({ tx, deleteLogin: async (sub) => { deleted.push(sub); } });
  assert.ok(done.some((d) => d.group_id === t.groupId));
  assert.equal(await count(`select count(*)::int n from "group" where id = $1`, [t.groupId]), 0);
  assert.equal(await count(`select count(*)::int n from person where group_id = $1`, [t.groupId]), 0);
  // The agreement record stays, ended, for 6 years after its end (rule 25, migration 032).
  assert.equal(await count(`select count(*)::int n from school_agreement where group_id = $1 and ended_at is not null`, [t.groupId]), 1);
  assert.equal(await count(`select count(*)::int n from activity_event where group_id = $1`, [t.groupId]), 0);
  assert.equal(await count(`select count(*)::int n from account where id = $1`, [t.pupil.accountId]), 0);
  assert.equal(await count(`select count(*)::int n from account where id = $1`, [t.admin.accountId]), 1);
  assert.equal(deleted.length, 1);
  const a = await one(`select after from audit_log where action = 'retention.delete' and target_id = $1`, [t.groupId]);
  assert.equal(a.after.people, 2);
  assert.equal(a.after.logins_deleted, 1);
});

test("a new agreement before the sweep stops the deletion", async () => {
  const t = await endedSchool();
  await tx((db) => ag.recordAgreement(db, { groupId: t.groupId, signerPersonId: t.admin.personId, role: "Principal" }));
  await rt.runRetention({ tx });
  assert.equal(await count(`select count(*)::int n from person where group_id = $1`, [t.groupId]), 2);
  assert.equal((await ag.agreementState(pool, t.groupId)).state, "active");
});

test("only a paid plan ending: the school drops to free and keeps its data", async () => {
  const t = await endedSchool("1 day");
  await tx((db) => ag.recordAgreement(db, { groupId: t.groupId, signerPersonId: t.admin.personId, role: "Principal" }));
  await pool.query(`update subscription set status = 'cancelled' where group_id = $1`, [t.groupId]);
  await pool.query(`insert into subscription (group_id, plan_code, status, source, ends_at) values ($1,'school','active','admin', now() - interval '1 minute')`, [t.groupId]);
  await tx((db) => expireDue(db, { groupId: t.groupId }));
  assert.equal((await one(`select plan_code from subscription where group_id = $1 and status = 'active' and scope = '*'`, [t.groupId])).plan_code, "free");
  assert.equal((await ag.agreementState(pool, t.groupId)).state, "active");
  assert.equal(await count(`select count(*)::int n from person where group_id = $1`, [t.groupId]), 2);
});
