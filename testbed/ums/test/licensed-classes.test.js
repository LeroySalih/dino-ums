// Which classes an app's school licence covers (src/licensedclasses.js), the
// school admin page and the site admin op. Against a throwaway *_test database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash, randomBytes } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const lc = await import("../src/licensedclasses.js");
const { adminOp } = await import("../src/admin.js");

const APP = "material-shop";
let n = 0;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const account = (admin = false) => one(`insert into account (keycloak_sub, email, is_platform_admin) values ($1,$2,$3) returning *`,
  [randomUUID(), `lc${++n}-${Date.now()}@example.test`, admin]);

/** A school on the base School plan (All apps), Materials Shop on, `k` classes, a school admin and a teacher. */
async function school({ k = 3, plan = "school" } = {}) {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school', $1, 'SA') returning id`, [`Lc ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification) values ($1,$2,$3,'SA','verified') returning *`,
    [g, `Lc School ${n}`, `lc-${n}-${Date.now()}`]);
  await pool.query(`insert into subscription (group_id, plan_code, status, source) values ($1,$2,'active','admin')`, [g, plan]);
  await pool.query(`insert into school_app (school_id, app_code, enabled) values ($1,$2,true), ($1,'dino',true)`, [s.id, APP]);
  const mk = async (role) => {
    const acc = await account();
    const pe = (await one(`insert into person (account_id, group_id, given_name) values ($1,$2,'P') returning id`, [acc.id, g])).id;
    await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,$3,'active')`, [pe, s.id, role]);
    return { account: acc, personId: pe };
  };
  const admin = await mk("school_admin"), teacher = await mk("teacher");
  const classes = [];
  for (let i = 0; i < k; i++) {
    const c = await one(`insert into class (school_id, group_id, name, code) values ($1,$2,$3,$3) returning id`, [s.id, g, `26-${10 + i}-DT`]);
    await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,'teacher','active')`, [c.id, teacher.personId]);
    classes.push(c.id);
  }
  return { groupId: g, school: s, admin, teacher, classes };
}
const actor = { capacity: "test", via: "test" };

before(async () => { await migrate({ log: () => {} }); });
after(async () => { await pool.end(); });

test("the School plan caps the Materials Shop at 20 classes across the school; DINO has no cap, but is listed too", async () => {
  const t = await school();
  assert.equal(await lc.classLimit(pool, t.groupId, APP), 20);
  assert.equal(await lc.classLimit(pool, t.groupId, "dino"), null);
  const apps = await lc.classChoiceApps(pool, t.school);
  assert.deepEqual(apps.map((a) => [a.app, a.limit, a.chosen]).sort(), [["dino", null, false], [APP, 20, false]]);
});

test("an app with no cap: the school can still choose its classes, as many as it likes", async () => {
  const t = await school({ k: 3 });
  const r = await tx((db) => lc.setLicensedClasses(db, { schoolId: t.school.id, appCode: "dino", classIds: t.classes, actor }));
  assert.equal(r.limit, null);
  assert.equal(r.class_ids.length, 3);
  const one1 = await tx((db) => lc.setLicensedClasses(db, { schoolId: t.school.id, appCode: "dino", classIds: [t.classes[2]], actor }));
  assert.deepEqual(one1.class_ids, [t.classes[2]]);
  const m = await lc.licensedMap(pool, t.classes, "dino");
  assert.equal(m.get(t.classes[2]), true);
  assert.equal(m.get(t.classes[0]), false);
  assert.deepEqual(await lc.licensedMap(pool, t.classes, APP), new Map(), "each app has its own choice");
  await assert.rejects(tx((db) => lc.setLicensedClasses(db, { schoolId: t.school.id, appCode: "db-sim", classIds: [], actor })), (e) => e.code === "app_not_enabled");
});

test("choose, refuse too many or other schools' classes, clear", async () => {
  const t = await school({ k: 3 }), other = await school({ k: 1 });
  assert.deepEqual(await lc.licensedMap(pool, t.classes, APP), new Map(), "not chosen: nothing reported");

  const r = await tx((db) => lc.setLicensedClasses(db, { schoolId: t.school.id, appCode: APP, classIds: t.classes.slice(0, 2), actor }));
  assert.equal(r.chosen, true);
  assert.equal(r.class_ids.length, 2);
  const m = await lc.licensedMap(pool, t.classes, APP);
  assert.equal(m.get(t.classes[0]), true);
  assert.equal(m.get(t.classes[2]), false);

  const mine = await lc.licensedClassesFor(pool, t.teacher.personId, APP);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].limit, 20);
  assert.deepEqual(mine[0].class_ids.sort(), t.classes.slice(0, 2).sort());

  await assert.rejects(tx((db) => lc.setLicensedClasses(db, { schoolId: t.school.id, appCode: APP, classIds: [other.classes[0]], actor })), (e) => e.code === "bad_class");
  await pool.query(`delete from plan_feature where plan_code = 'school' and app_code = $1 and feature_key = 'max_classes'`, [APP]);
  await pool.query(`insert into plan_feature (plan_code, app_code, feature_key, value) values ('school',$1,'max_classes','1')`, [APP]);
  try {
    await assert.rejects(tx((db) => lc.setLicensedClasses(db, { schoolId: t.school.id, appCode: APP, classIds: t.classes.slice(0, 2), actor })), (e) => e.code === "too_many_classes");
  } finally {
    await pool.query(`update plan_feature set value = '20' where plan_code = 'school' and app_code = $1 and feature_key = 'max_classes'`, [APP]);
  }

  const cleared = await tx((db) => lc.setLicensedClasses(db, { schoolId: t.school.id, appCode: APP, classIds: null, actor }));
  assert.equal(cleared.chosen, false);
  assert.deepEqual(await lc.licensedMap(pool, t.classes, APP), new Map());
  const log = await one(`select count(*)::int n from audit_log where action = 'school_app.licensed_classes' and target_id = $1`, [t.school.id]);
  assert.equal(log.n, 2);
});

// --- pages ----------------------------------------------------------------------------------

const { web } = await import("../src/web.js");
const { siteAdmin } = await import("../src/siteadmin.js");
let base, server;
before(async () => {
  const app = express();
  app.use(web);
  app.use(siteAdmin);
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.code ?? "internal", message: err.message }));
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

async function sessionFor(accountId) {
  const token = randomBytes(32).toString("base64url"), csrf = "csrf-" + randomBytes(8).toString("hex");
  await pool.query(`insert into web_session (id_hash, account_id, csrf, expires_at) values ($1,$2,$3, now() + interval '1 hour')`,
    [createHash("sha256").update(token).digest("hex"), accountId, csrf]);
  return { cookie: `ums_web=${token}`, csrf };
}
const get = (path, s) => fetch(base + path, { headers: s ? { cookie: s.cookie } : {}, redirect: "manual" });
const post = (path, s, form) => fetch(base + path, { method: "POST", redirect: "manual",
  headers: { "content-type": "application/x-www-form-urlencoded", ...(s ? { cookie: s.cookie } : {}) }, body: form });

test("school admin page: pick the classes; teachers can't", async () => {
  const t = await school({ k: 3 });
  const s = await sessionFor(t.admin.account.id);
  const html = await (await get(`/school/${t.school.id}`, s)).text();
  assert.match(html, /Classes each app covers/);
  assert.match(html, /Classes The Materials Shop covers/);
  assert.match(html, /Classes DINO covers<\/strong>: every class \(none chosen\)/);
  assert.match(html, /None chosen yet/);
  assert.match(html, /26-10-DT/);
  assert.match(html, /<script src="\/signup\/assets\/js\/class-table.js" defer><\/script>/, "filter and sort script");
  assert.match(html, /name="ct-filter"[^>]*form="ct-material-shop-none"/, "filter box is not part of the saved form");

  const form = new URLSearchParams([["csrf", s.csrf], ["app", APP], ["class", t.classes[0]], ["class", t.classes[1]]]);
  const r = await post(`/school/${t.school.id}/licensed-classes`, s, form);
  assert.equal(r.status, 303);
  assert.match(await (await get(`/school/${t.school.id}`, s)).text(), /2 of 20/);

  const teacher = await sessionFor(t.teacher.account.id);
  assert.equal((await post(`/school/${t.school.id}/licensed-classes`, teacher, new URLSearchParams([["csrf", teacher.csrf], ["app", APP]]))).status, 403);
  assert.equal((await lc.choiceFor(pool, t.school.id, APP)).class_ids.length, 2);

  const reset = await post(`/school/${t.school.id}/licensed-classes`, s, new URLSearchParams([["csrf", s.csrf], ["app", APP], ["reset", "yes"]]));
  assert.equal(reset.status, 303);
  assert.equal((await lc.choiceFor(pool, t.school.id, APP)).chosen, false);
});

test("site admin: read and set through the admin op and page", async () => {
  const t = await school({ k: 2 });
  const me = await account(true);
  const r = await adminOp("admin.read.licensed_classes", { accountId: me.id, params: { id: t.school.id } });
  assert.equal(r.apps.find((x) => x.app === APP).limit, 20);
  assert.equal(r.apps.find((x) => x.app === "dino").limit, null);
  assert.equal(r.classes.length, 2);
  const set = await adminOp("admin.licensed_classes.set", { accountId: me.id, params: { id: t.school.id, code: APP }, body: { class_ids: [t.classes[1]] } });
  assert.deepEqual(set.class_ids, [t.classes[1]]);

  const s = await sessionFor(me.id);
  const html = await (await get(`/admin/schools/${t.school.id}?tab=apps`, s)).text();
  assert.match(html, /1 of 20/);
  const p = await post(`/admin/schools/${t.school.id}/licensed-classes/${APP}`, s, new URLSearchParams([["csrf", s.csrf], ["class", t.classes[0]], ["class", t.classes[1]]]));
  assert.equal(p.status, 303);
  assert.equal((await lc.choiceFor(pool, t.school.id, APP)).class_ids.length, 2);
});
