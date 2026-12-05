// "Schools only" cleanup (src/cleanup.js), against a throwaway *_test database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { planCleanup, applyCleanup } = await import("../src/cleanup.js");
const { legacySoloTeacher } = await import("./legacy.js");

let n = 0;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const count = async (sql, p) => (await one(sql, p)).n;

async function school({ verified = true } = {}) {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school', $1, 'SA') returning id`, [`Cl school ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification) values ($1,$2,$3,'SA',$4) returning id`,
    [g, `Cl ${n}`, `cl-${n}-${Date.now()}`, verified ? "verified" : "unverified"]);
  return { groupId: g, schoolId: s.id };
}

// A fresh database for each test run: the cleanup works on every leftover group.
before(async () => { await migrate({ reset: true, log: () => {} }); });
after(async () => { await pool.end(); });

test("preview lists solo spaces, their pupils, billing and logins, and changes nothing; confirm removes them", async () => {
  // 1. A solo teacher with a class and a pupil who joined it (username login only).
  const t1 = await tx((db) => legacySoloTeacher(db, { given: "Tara", family: "Solo" }));
  const cls = await one(`insert into class (school_id, group_id, name, join_code) values ($1,$2,'Solo 7A','SOLO01') returning id`, [t1.school_id, t1.group_id]);
  const kidAcc = await one(`insert into account (keycloak_sub, username) values ($1,$2) returning id, keycloak_sub`, [randomUUID(), `kid${++n}`]);
  const kid = await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Kid','Zed') returning id`, [kidAcc.id, t1.group_id]);
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'pupil','active')`, [kid.id, t1.school_id]);
  await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,'pupil','active')`, [cls.id, kid.id]);
  await pool.query(`insert into activity_event (app_code, idempotency_key, group_id, person_id, event_type, occurred_at) values ('dino',$1,$2,$3,'login',now())`,
    [`t-${n}`, t1.group_id, kid.id]);
  // ...on a paid sandbox plan with a trial claim and a licence pause.
  await pool.query(`update subscription set status = 'cancelled' where group_id = $1`, [t1.group_id]);
  const sub = await one(`insert into subscription (group_id, plan_code, status, source, paddle_subscription_id, paddle_status, scope)
                         values ($1,'materials-shop-teacher-paid','active','paddle','sub_solo_1','active','material-shop') returning id`, [t1.group_id]);
  await pool.query(`insert into subscription (group_id, plan_code, status, source) values ($1,'free','active','default')`, [t1.group_id]);
  await pool.query(`insert into trial_claim (key_type, key_value, group_id, subscription_id) values ('account',$1,$2,$3)`, [t1.account_id, t1.group_id, sub.id]);

  // 2. A teacher who also teaches at a verified school: keeps login and school.
  const sch = await school();
  const both = await tx((db) => legacySoloTeacher(db, { given: "Leo", family: "Both" }));
  const schoolPerson = await one(`insert into person (account_id, group_id, given_name) values ($1,$2,'Leo') returning id`, [both.account_id, sch.groupId]);
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'teacher','active')`, [schoolPerson.id, sch.schoolId]);
  await pool.query(`insert into licence_pause (account_id, teacher_group_id, paddle_subscription_id, covering_group_id, state)
                    values ($1,$2,'sub_paused_x',$3,'cancelled')`, [both.account_id, both.group_id, sch.groupId]);

  // 3. A platform admin's solo space: the login stays.
  const adminT = await tx((db) => legacySoloTeacher(db, { given: "Ada" }));
  await pool.query(`update account set is_platform_admin = true where id = $1`, [adminT.account_id]);

  // An unverified school is listed but kept.
  const unv = await school({ verified: false });

  const plan = await tx((db) => planCleanup(db, { paddleEnv: "sandbox" }));
  assert.equal(plan.removes.groups, 3);
  assert.equal(plan.removes.people, 4);
  assert.equal(plan.removes.classes, 1);
  assert.deepEqual(plan.paddle_to_cancel, ["sub_solo_1"]);
  const actions = Object.fromEntries(plan.accounts.map((a) => [a.id, a.action]));
  assert.equal(actions[t1.account_id], "delete");
  assert.equal(actions[kidAcc.id], "delete");
  assert.equal(actions[both.account_id], "keep (has a school)");
  assert.equal(actions[adminT.account_id], "keep (platform admin)");
  assert.equal(plan.removes.logins, 2);
  assert.ok(plan.groups.find((g) => g.id === t1.group_id).owner.startsWith("Tara"));
  assert.ok(!JSON.stringify(plan).includes("Solo\""), "no family names, only initials");
  assert.ok(plan.kept_unverified_schools.some((s) => s.id === unv.schoolId));
  assert.equal(plan.can_apply, true);
  assert.equal(await count(`select count(*)::int n from "group" where kind = 'solo_teacher'`), 3, "preview changed nothing");

  // Live Paddle (or none set up) blocks it.
  const live = await tx((db) => planCleanup(db, { paddleEnv: "production" }));
  assert.equal(live.can_apply, false);
  assert.match(live.blockers[0], /Live Paddle/);
  await assert.rejects(tx((db) => applyCleanup(db, { paddleEnv: null, cancelPaddle: async () => {} })), { code: "cannot_clean_up" });

  const cancelled = [];
  const done = await tx((db) => applyCleanup(db, { paddleEnv: "sandbox", cancelPaddle: async (id) => { cancelled.push(id); } }));
  assert.deepEqual(cancelled, ["sub_solo_1"]);
  assert.deepEqual(done.keycloak_subs.sort(), [t1.sub, kidAcc.keycloak_sub].sort());

  assert.equal(await count(`select count(*)::int n from "group" where kind in ('solo_teacher','personal')`), 0);
  assert.equal(await count(`select count(*)::int n from school where is_personal`), 0);
  assert.equal(await count(`select count(*)::int n from account where id = any($1::uuid[])`, [[t1.account_id, kidAcc.id]]), 0);
  assert.equal(await count(`select count(*)::int n from account where id = any($1::uuid[])`, [[both.account_id, adminT.account_id]]), 2);
  assert.equal((await one(`select status from membership where person_id = $1`, [schoolPerson.id])).status, "active");
  assert.equal(await count(`select count(*)::int n from licence_pause`), 0);
  assert.equal(await count(`select count(*)::int n from activity_event where person_id = $1`, [kid.id]), 0);
  assert.equal(await count(`select count(*)::int n from school where id = $1`, [unv.schoolId]), 1);
  assert.equal(await count(`select count(*)::int n from audit_log where action = 'cleanup.schools_only'`), 1);

  // Running again finds nothing.
  const again = await tx((db) => planCleanup(db, { paddleEnv: "sandbox" }));
  assert.equal(again.removes.groups, 0);
});

test("a Paddle failure undoes nothing it has not started: the cleanup stops before deleting", async () => {
  const t = await tx((db) => legacySoloTeacher(db));
  await pool.query(`update subscription set status = 'cancelled' where group_id = $1`, [t.group_id]);
  await pool.query(`insert into subscription (group_id, plan_code, status, source, paddle_subscription_id, paddle_status, scope)
                    values ($1,'materials-shop-teacher-paid','active','paddle','sub_fail_1','active','material-shop')`, [t.group_id]);
  await assert.rejects(tx((db) => applyCleanup(db, { paddleEnv: "sandbox", cancelPaddle: async () => { throw new Error("Paddle down"); } })), /Paddle down/);
  assert.equal(await count(`select count(*)::int n from "group" where id = $1`, [t.group_id]), 1);
});
