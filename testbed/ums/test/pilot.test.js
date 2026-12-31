// Pilot schools: a school-level setting. While the pilot runs, every class
// works as normal, even before verification and a data agreement.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { schoolFlowsOn } from "./flows.mjs";
import { randomUUID } from "node:crypto";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const pl = await import("../src/pilot.js");
const cl = await import("../src/classes.js");
const { capsFor } = await import("../src/caps.js");
const ag = await import("../src/agreements.js");

let n = 0;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const { asAdmin } = await import("./asadmin.js");
const account = async () => one(`insert into account (keycloak_sub, email) values ($1,$2) returning *`, [randomUUID(), `pl${++n}-${Date.now()}@example.test`]);

async function pilotSchool({ agreement = true, until = null, verification = "verified" } = {}) {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'SA') returning id`, [`Pl ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification) values ($1,$2,$3,'SA',$4) returning *`, [g, `Pl ${n}`, `pl-${n}-${Date.now()}`, verification]);
  if (agreement) await pool.query(`insert into school_agreement (group_id, version, method, signer_name, signer_role) values ($1,'t','recorded','X','Principal')`, [g]);
  await pool.query(`insert into school_app (school_id, app_code) values ($1,'dino')`, [s.id]);
  const acc = await account();
  const t = (await one(`insert into person (account_id, group_id, given_name) values ($1,$2,'Tess') returning id`, [acc.id, g])).id;
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'teacher','active')`, [t, s.id]);
  const ctx = { sub: t, acct: acc.id, grp: g, aud: "dino", caps: await capsFor(pool, t) };
  await tx((db) => pl.setSchoolRollout(db, { schoolId: s.id, rollout: "pilot", pilotUntil: until, actor: { via: "test" } }));
  const classA = await tx((db) => cl.createClass(db, { ctx: asAdmin(ctx), name: "7A" }));
  const classB = await tx((db) => cl.createClass(db, { ctx: asAdmin(ctx), name: "7B" }));
  return { groupId: g, school: s, teacherPerson: t, ctx: { ...ctx, caps: await capsFor(pool, t) }, classA, classB };
}

before(async () => { await migrate({ log: () => {} }); await schoolFlowsOn(pool); });
after(async () => { await pool.end(); });

test("pilot school: every class works as normal, with no agreement and before verification", async () => {
  const t = await pilotSchool({ agreement: false, verification: "unverified", until: "2027-06-30" });
  assert.equal((await ag.agreementState(pool, t.groupId)).state, "pilot");
  for (const c of [t.classA, t.classB]) {
    const j = await tx(async (db) => cl.joinClass(db, { account: await account(), joinCode: c.join_code, via: "dino", isNew: true }));
    const ok = await tx((db) => cl.decideJoin(db, { ctx: t.ctx, classId: c.id, personId: j.person_id, approve: true }));
    assert.equal(ok.status, "active");
  }
  assert.ok(await one(`select 1 as x from audit_log where action = 'school.rollout' and target_id = $1`, [t.school.id]));
});

test("after the pilot's last day, the school needs verification and an agreement; then it carries on", async () => {
  const t = await pilotSchool({ agreement: false, verification: "unverified", until: "2027-06-30" });
  const before = await tx(async (db) => cl.joinClass(db, { account: await account(), joinCode: t.classA.join_code, via: "dino", isNew: true }));
  await pool.query(`update school set pilot_until = current_date - 1 where id = $1`, [t.school.id]);
  assert.equal((await ag.agreementState(pool, t.groupId)).state, "none");
  await assert.rejects(tx(async (db) => cl.joinClass(db, { account: await account(), joinCode: t.classB.join_code, via: "dino", isNew: true })));

  // Verified + agreement signed: the same classes carry on, nothing to move.
  await pool.query(`update school set verification = 'verified' where id = $1`, [t.school.id]);
  await pool.query(`insert into school_agreement (group_id, version, method, signer_name, signer_role) values ($1,'t','recorded','X','Principal')`, [t.groupId]);
  assert.equal((await ag.agreementState(pool, t.groupId)).state, "active");
  await tx(async (db) => cl.joinClass(db, { account: await account(), joinCode: t.classB.join_code, via: "dino", isNew: true }));
  const kept = await one(`select status from class_member where person_id = $1`, [before.person_id]);
  assert.ok(kept, "pupils from the pilot are still in their class");
});

test("schools are school-wide unless set to pilot", async () => {
  const s = await one(`insert into school (group_id, name, short_code, country_code) values ((select id from "group" limit 1),'X',$1,'SA') returning rollout`, [`plx-${Date.now()}`]);
  assert.equal(s.rollout, "school_wide");
  await assert.rejects(tx((db) => pl.setSchoolRollout(db, { schoolId: randomUUID(), rollout: "beta", actor: {} })), (e) => e.status === 400);
});

test("the account page shows each school once, with its status (pilot, verified, agreement)", async () => {
  const express = (await import("express")).default;
  const { createHash, randomBytes } = await import("node:crypto");
  const { web } = await import("../src/web.js");
  const t = await pilotSchool();
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'school_admin','active')`, [t.teacherPerson, t.school.id]);
  const app = express();
  app.use(web);
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  try {
    const token = randomBytes(32).toString("base64url");
    await pool.query(`insert into web_session (id_hash, account_id, csrf, expires_at) values ($1,$2,'x', now() + interval '1 hour')`,
      [createHash("sha256").update(token).digest("hex"), t.ctx.acct]);
    const html = await (await fetch(`http://127.0.0.1:${server.address().port}/account`, { headers: { cookie: `ums_web=${token}` } })).text();
    assert.match(html, /School admin, Teacher/);
    assert.match(html, /Status: Pilot · verified · data agreement in force/);
    const main = html.slice(html.indexOf("<main"));
    assert.equal(main.split(t.school.name).length - 1, 2, "school named once in the list (plus the export button)");
  } finally {
    server.close();
  }
});

test("status line shows the pilot's end date", async () => {
  const { schoolStatus } = await import("../src/web.js");
  const line = schoolStatus({ rollout: "pilot", pilot_until: "2027-06-30", verification: "verified", data: { state: "pilot" } });
  assert.equal(line, "Pilot until 30 June 2027 · verified · no data agreement yet (not needed during the pilot)");
  assert.match(schoolStatus({ rollout: "pilot", pilot_until: "2020-01-31", verification: "verified", data: { state: "none" } }), /^Pilot ended 31 January 2020/);
});
