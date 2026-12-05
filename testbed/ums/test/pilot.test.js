// Pilot schools: pupils only through pilot classes; staff not limited.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const pl = await import("../src/pilot.js");
const cl = await import("../src/classes.js");
const { capsFor } = await import("../src/caps.js");

let n = 0;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const account = async () => one(`insert into account (keycloak_sub, email) values ($1,$2) returning *`, [randomUUID(), `pl${++n}-${Date.now()}@example.test`]);

async function pilotSchool() {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'SA') returning id`, [`Pl ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification) values ($1,$2,$3,'SA','verified') returning *`, [g, `Pl ${n}`, `pl-${n}-${Date.now()}`]);
  await pool.query(`insert into school_agreement (group_id, version, method, signer_name, signer_role) values ($1,'t','recorded','X','Principal')`, [g]);
  const acc = await account();
  const t = (await one(`insert into person (account_id, group_id, given_name) values ($1,$2,'Tess') returning id`, [acc.id, g])).id;
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'teacher','active')`, [t, s.id]);
  const ctx = { sub: t, acct: acc.id, grp: g, aud: "dino", caps: await capsFor(pool, t) };
  const inPilot = await tx((db) => cl.createClass(db, { ctx, name: "Pilot 7A" }));
  const outside = await tx((db) => cl.createClass(db, { ctx: { ...ctx, caps: ctx.caps }, name: "Other 7B" }));
  await tx((db) => pl.setSchoolRollout(db, { schoolId: s.id, rollout: "pilot", actor: { via: "test" } }));
  await tx((db) => pl.setClassPilot(db, { classId: inPilot.id, pilot: true, actor: { via: "test" } }));
  return { groupId: g, school: s, teacherPerson: t, ctx: { ...ctx, caps: await capsFor(pool, t) }, inPilot, outside };
}

before(async () => { await migrate({ log: () => {} }); });
after(async () => { await pool.end(); });

test("pilot school: pupils join and are let in only through pilot classes", async () => {
  const t = await pilotSchool();
  await assert.rejects(tx(async (db) => cl.joinClass(db, { account: await account(), joinCode: t.outside.join_code, via: "dino" })),
    (e) => e.code === "class_not_in_pilot");
  const j = await tx(async (db) => cl.joinClass(db, { account: await account(), joinCode: t.inPilot.join_code, via: "dino" }));
  const ok = await tx((db) => cl.decideJoin(db, { ctx: t.ctx, classId: t.inPilot.id, personId: j.person_id, approve: true }));
  assert.equal(ok.status, "active");
  assert.equal(await pl.pupilMaySignIn(pool, j.person_id), true);
});

test("pilot school: a pupil outside the pilot can't sign in; going school-wide lets them", async () => {
  const t = await pilotSchool();
  const acc = await account();
  const p = (await one(`insert into person (account_id, group_id, given_name) values ($1,$2,'Pip') returning id`, [acc.id, t.groupId])).id;
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'pupil','active')`, [p, t.school.id]);
  await pool.query(`insert into class_member (class_id, person_id, role) values ($1,$2,'pupil')`, [t.outside.id, p]);
  assert.equal(await pl.pupilMaySignIn(pool, p), false);

  // A parent of that pupil is also kept out; staff are not limited.
  const par = (await one(`insert into person (account_id, group_id, given_name) values ($1,$2,'Pam') returning id`, [(await account()).id, t.groupId])).id;
  await pool.query(`insert into guardianship (guardian_person_id, pupil_person_id, relationship, status) values ($1,$2,'mother','active')`, [par, p]);
  assert.equal(await pl.pupilMaySignIn(pool, par), false);
  assert.equal(await pl.pupilMaySignIn(pool, t.teacherPerson), true);

  await tx((db) => pl.setClassPilot(db, { classId: t.outside.id, pilot: true, actor: { via: "test" } }));
  assert.equal(await pl.pupilMaySignIn(pool, p), true);
  await tx((db) => pl.setClassPilot(db, { classId: t.outside.id, pilot: false, actor: { via: "test" } }));
  await tx((db) => pl.setSchoolRollout(db, { schoolId: t.school.id, rollout: "school_wide", actor: { via: "test" } }));
  assert.equal(await pl.pupilMaySignIn(pool, p), true);
  assert.equal(await pl.pupilMaySignIn(pool, par), true);
  assert.ok(await one(`select 1 as x from audit_log where action = 'school.rollout' and target_id = $1`, [t.school.id]));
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
    assert.match(html, /Status: Pilot \(only pilot classes use the apps\) · verified · data agreement in force/);
    assert.equal(html.split(t.school.name).length - 1, 2, "school named once in the list (plus the export button)");
  } finally {
    server.close();
  }
});
