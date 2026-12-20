// The school admin's "Pupil data" section (Leroy, Dec 19 2026): switch the
// access rules off/shadow/on, approve what each app asked for (never more),
// and read the rules. src/web.js pupilDataSection, src/access.js.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { web } = await import("../src/web.js");
const { createWebSession } = await import("../src/websession.js");
const access = await import("../src/access.js");

let base, server, n = 0;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
before(async () => {
  await migrate({ log: () => {} });
  const app = express();
  app.use(web);
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await pool.end(); });

async function school() {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'SA') returning id`, [`AP group ${++n}`])).id;
  // A school from before new schools started on (migration 026): rules off.
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification, rollout, access_rules)
    values ($1,$2,$3,'SA','verified','pilot','off') returning *`, [g, `AP School ${n}`, `ap-${n}-${Date.now()}`]);
  const people = {};
  for (const role of ["school_admin", "teacher"]) {
    const acc = await one(`insert into account (keycloak_sub, email) values ($1,$2) returning *`, [randomUUID(), `apg${++n}-${Date.now()}@example.test`]);
    const pe = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Rae','Example') returning id`, [acc.id, g])).id;
    await pool.query(`insert into membership (person_id, school_id, role, status, started_at) values ($1,$2,$3,'active',now())`, [pe, s.id, role]);
    people[role] = acc;
  }
  // An app the school switched on, which asks for basic and the sensitive group.
  const app = `apg${++n}x${Date.now()}`;
  await pool.query(`insert into app (code, name, keycloak_client_id, approved) values ($1,'Test App',$1,true)`, [app]);
  await pool.query(`insert into school_app (school_id, app_code) values ($1,$2)`, [s.id, app]);
  await pool.query(`insert into app_scope (app_code, group_key, actions) values ($1,'basic','{read}'), ($1,'sensitive','{create,read,update,delete}')`, [app]);
  return { school: s, people, app };
}
async function session(acc) {
  let cookie;
  const { csrf } = await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId: acc.id });
  return { cookie, csrf };
}
const get = async (path, who) => fetch(base + path, { headers: { cookie: who.cookie } });
const post = (path, who, fields) => fetch(base + path, { method: "post", redirect: "manual",
  headers: { cookie: who.cookie, "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams([["csrf", who.csrf], ...fields]) });

test("the school page shows the switch, each app's request waiting for approval, and the rules", async () => {
  const t = await school();
  const html = await (await get(`/school/${t.school.id}?section=pupil-data`, await session(t.people.school_admin))).text();
  assert.match(html, /<h2 id="pupil-data">Pupil data<\/h2>/);
  assert.match(html, /<input type="radio" name="mode" value="off" checked>/);
  assert.match(html, /Test App <strong class="lg-small">\(waiting for your approval\)<\/strong>/);
  assert.match(html, /name="allow" value="sensitive:update"/);
  assert.match(html, /On Learning Support Plan/);
  assert.match(html, /Teacher<\/td><td>pupils in their own classes<\/td><td>Basic/);
});

test("a school admin switches the rules on and approves part of an app's request; never more than asked", async () => {
  const t = await school();
  const admin = await session(t.people.school_admin);
  const mode = await post(`/school/${t.school.id}/access/mode`, admin, [["mode", "on"]]);
  assert.equal(mode.status, 303);
  assert.equal(mode.headers.get("location"), `/school/${t.school.id}?section=pupil-data&done=access_mode`, "back to the Pupil data section");
  assert.equal(await access.accessMode(pool, t.school.id), "on");
  const r = await post(`/school/${t.school.id}/access/apps/${t.app}`, admin, [["allow", "basic:read"], ["allow", "sensitive:read"], ["allow", "sensitive:update"]]);
  assert.equal(r.status, 303);
  const a = (await access.schoolAccess(pool, t.school.id)).apps.find((x) => x.code === t.app);
  assert.deepEqual(a.approved.map((p) => `${p.field_group}:${p.actions.join("+")}`), ["basic:read", "sensitive:read+update"]);
  assert.equal(a.waiting, true, "create and delete were not ticked, so the request still waits");
  const html = await (await get(`/school/${t.school.id}?section=pupil-data`, admin)).text();
  assert.match(html, /value="sensitive:update" checked/);
  assert.doesNotMatch(html, /value="sensitive:delete" checked/);
  // More than the app asked for is refused.
  const more = await post(`/school/${t.school.id}/access/apps/${t.app}`, admin, [["allow", "academic:read"]]);
  assert.equal(more.status, 400);
  const audit = (await pool.query(`select action from audit_log where target_id = $1 and action like 'access.%' order by id`, [t.school.id])).rows.map((x) => x.action);
  assert.deepEqual(audit, ["access.mode", "access.app_approval"]);
});

test("teachers can't change the rules or approvals", async () => {
  const t = await school();
  const teacher = await session(t.people.teacher);
  assert.equal((await post(`/school/${t.school.id}/access/mode`, teacher, [["mode", "on"]])).status, 403);
  assert.equal((await post(`/school/${t.school.id}/access/apps/${t.app}`, teacher, [["allow", "sensitive:read"]])).status, 403);
  assert.equal(await access.accessMode(pool, t.school.id), "off");
});
