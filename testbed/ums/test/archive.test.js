// Archive a school (Leroy, Dec 11 2026): from the site admin Schools list.
// The school, its classes and its members' memberships stop working and it is
// hidden from the default list. Unarchive puts back exactly what was changed.
// People who are also in another school keep that school.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { schoolFlowsOn } from "./flows.mjs";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { web } = await import("../src/web.js");
const { siteAdmin } = await import("../src/siteadmin.js");
const { adminOp } = await import("../src/admin.js");
const { createWebSession } = await import("../src/websession.js");
const { capsFor } = await import("../src/caps.js");
const { appEnabledFor } = await import("../src/agreements.js");
const { archivedOnly, cutOffByArchive } = await import("../src/archive.js");
const { joinClass } = await import("../src/classes.js");

let base, server, n = 0;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];

before(async () => {
  await migrate({ log: () => {} }); await schoolFlowsOn(pool);
  const app = express();
  app.use(web);
  app.use(siteAdmin);
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await pool.end(); });

const account = async ({ admin = false } = {}) => one(`insert into account (keycloak_sub, email, is_platform_admin) values ($1,$2,$3) returning *`,
  [randomUUID(), `ar${++n}-${Date.now()}@example.test`, admin]);
async function session(acc) {
  let cookie;
  const { csrf } = await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId: acc.id });
  return { cookie, csrf, account: acc };
}
const get = (path, who) => fetch(base + path, { headers: { cookie: who.cookie }, redirect: "manual" });
const post = (path, who, fields = {}) => fetch(base + path, { method: "POST", redirect: "manual",
  headers: { cookie: who.cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: who.csrf, ...fields }) });

/** A verified school with an agreement, in its own group (or groupId), with an app switched on. */
async function school({ groupId = null, name = "Archive School" } = {}) {
  const g = groupId ?? (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'SA') returning id`, [`AR group ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification) values ($1,$2,$3,'SA','verified') returning *`,
    [g, `${name} ${++n}`, `ar-${n}-${Date.now()}`]);
  if (!groupId) await pool.query(`insert into school_agreement (group_id, version, method, signer_name, signer_role) values ($1,'t','recorded','X','Principal')`, [g]);
  await pool.query(`insert into school_app (school_id, app_code) values ($1,'dino')`, [s.id]);
  return { groupId: g, school: s };
}
async function person(acc, groupId, given = "Pip") {
  return (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,$3,'Zed') returning id`, [acc.id, groupId, given])).id;
}
const member = (personId, schoolId, role, status = "active") =>
  one(`insert into membership (person_id, school_id, role, status) values ($1,$2,$3,$4) returning id`, [personId, schoolId, role, status]);
const klass = (t, name, status = "active") =>
  one(`insert into class (school_id, group_id, name, join_code, status) values ($1,$2,$3,$4,$5) returning *`,
    [t.school.id, t.groupId, name, `J${(++n).toString(36).toUpperCase()}${Date.now().toString(36).slice(-5).toUpperCase()}`, status]);
const cutOff = async (personId) => Boolean((await one(`select ${cutOffByArchive("p")} as x from person p where p.id = $1`, [personId])).x);

/** A school with a teacher and pupil in a class, a disabled class, and a membership suspended for another reason. */
async function fullSchool() {
  const t = await school();
  const teacherAcc = await account();
  const pupilAcc = await account();
  const otherAcc = await account();
  const teacher = await person(teacherAcc, t.groupId, "Tess");
  const pupil = await person(pupilAcc, t.groupId, "Pip");
  const other = await person(otherAcc, t.groupId, "Sam");
  await member(teacher, t.school.id, "teacher");
  const pupilM = await member(pupil, t.school.id, "pupil");
  const suspended = await member(other, t.school.id, "pupil", "suspended");
  const c = await klass(t, "7A");
  const old = await klass(t, "Old", "archived");
  await pool.query(`insert into class_member (class_id, person_id, role) values ($1,$2,'teacher'),($1,$3,'pupil')`, [c.id, teacher, pupil]);
  return { ...t, teacherAcc, pupilAcc, teacher, pupil, pupilM, suspended, other, cls: c, old };
}

test("archive: classes disabled, memberships suspended, apps refused; unarchive puts back exactly those", async () => {
  const t = await fullSchool();
  const me = await account({ admin: true });
  assert.ok((await capsFor(pool, t.teacher)).some((c) => c.r === "teacher" && c.classes.includes(t.cls.id)));
  assert.equal(await appEnabledFor(pool, t.pupil, "dino"), true);

  const preview = await adminOp("admin.read.school_archive", { accountId: me.id, params: { id: t.school.id } });
  assert.deepEqual([preview.classes, preview.members, preview.accounts_with_no_other_school], [1, { pupil: 1, teacher: 1 }, 2]);
  await assert.rejects(adminOp("admin.school.archive", { accountId: me.id, params: { id: t.school.id }, body: {} }), (e) => e.status === 400);
  assert.equal((await one(`select status from school where id = $1`, [t.school.id])).status, "active", "nothing changes without confirm");

  const r = await adminOp("admin.school.archive", { accountId: me.id, params: { id: t.school.id }, body: { confirm: true, note: "Test school" } });
  assert.deepEqual([r.classes_disabled, r.memberships_suspended], [1, 2]);
  const s = await one(`select status, archived_by, archive_note from school where id = $1`, [t.school.id]);
  assert.deepEqual([s.status, s.archived_by, s.archive_note], ["archived", me.id, "Test school"]);
  assert.equal((await one(`select status from class where id = $1`, [t.cls.id])).status, "archived");
  assert.equal((await one(`select status from membership where id = $1`, [t.pupilM.id])).status, "suspended");
  // Sign-in: nothing left for them, and apps get school_archived.
  assert.deepEqual(await capsFor(pool, t.teacher), []);
  assert.equal(await appEnabledFor(pool, t.pupil, "dino"), false);
  assert.equal(await cutOff(t.pupil), true);
  assert.equal(await archivedOnly(pool, t.pupilAcc.id), true);
  assert.equal(await archivedOnly(pool, t.pupilAcc.id, t.groupId), true);
  // Nobody can join its classes; nothing is deleted.
  await assert.rejects(joinClass(pool, { account: await account(), joinCode: t.cls.join_code, via: "dino" }), (e) => e.status === 404);
  assert.equal((await one(`select count(*)::int n from class_member where class_id = $1 and status = 'active'`, [t.cls.id])).n, 2);
  const audit = await one(`select * from audit_log where action = 'admin.school.archive' and target_id = $1 and outcome = 'ok'`, [t.school.id]);
  assert.equal(audit.actor_account_id, me.id);
  await assert.rejects(adminOp("admin.school.archive", { accountId: me.id, params: { id: t.school.id }, body: { confirm: true } }), (e) => e.status === 409);

  // While archived, one member is ended for good.
  const m = await one(`select id from membership where person_id = $1`, [t.teacher]);
  await adminOp("admin.membership.change", { accountId: me.id, params: { id: m.id }, body: { action: "end" } });

  const u = await adminOp("admin.school.unarchive", { accountId: me.id, params: { id: t.school.id } });
  assert.deepEqual([u.classes_enabled, u.memberships_restored], [1, 1]);
  assert.equal((await one(`select status, archived_at from school where id = $1`, [t.school.id])).status, "active");
  assert.equal((await one(`select status from class where id = $1`, [t.cls.id])).status, "active");
  assert.equal((await one(`select status from class where id = $1`, [t.old.id])).status, "archived", "a class disabled before stays disabled");
  assert.equal((await one(`select status from membership where id = $1`, [t.pupilM.id])).status, "active");
  assert.equal((await one(`select status from membership where id = $1`, [t.suspended.id])).status, "suspended", "suspended for another reason stays suspended");
  assert.equal((await one(`select status from membership where id = $1`, [m.id])).status, "left", "ended while archived stays ended");
  assert.equal(await appEnabledFor(pool, t.pupil, "dino"), true);
  assert.equal(await cutOff(t.pupil), false);
  assert.equal((await one(`select count(*)::int n from membership where school_id = $1 and suspended_with_school`, [t.school.id])).n, 0);
  assert.ok(await one(`select 1 as x from audit_log where action = 'admin.school.unarchive' and target_id = $1 and outcome = 'ok'`, [t.school.id]));
  await assert.rejects(adminOp("admin.school.unarchive", { accountId: me.id, params: { id: t.school.id } }), (e) => e.status === 409);
});

test("people in another school keep it: another group, or another school in the same group", async () => {
  const a = await school();
  const b = await school();
  const c = await school({ groupId: a.groupId, name: "Sister School" });
  const me = await account({ admin: true });
  // Teacher in school A and in school B (two groups).
  const both = await account();
  const inA = await person(both, a.groupId, "Tess");
  const inB = await person(both, b.groupId, "Tess");
  await member(inA, a.school.id, "teacher");
  await member(inB, b.school.id, "teacher");
  // Teacher in schools A and C (same group).
  const sister = await account();
  const sp = await person(sister, a.groupId, "Sid");
  await member(sp, a.school.id, "teacher");
  await member(sp, c.school.id, "teacher");
  // Pupil only in A.
  const only = await account();
  const op = await person(only, a.groupId);
  await member(op, a.school.id, "pupil");

  const p = await adminOp("admin.read.school_archive", { accountId: me.id, params: { id: a.school.id } });
  assert.equal(p.accounts, 3);
  assert.equal(p.accounts_with_no_other_school, 1);
  assert.equal(p.other_schools_in_group, 1);
  await adminOp("admin.school.archive", { accountId: me.id, params: { id: a.school.id }, body: { confirm: true } });

  assert.equal(await cutOff(inA), true);
  assert.equal(await cutOff(inB), false);
  assert.equal(await archivedOnly(pool, both.id, b.groupId), false, "school B still works");
  assert.ok((await capsFor(pool, inB)).some((x) => x.r === "teacher"));
  assert.equal(await cutOff(sp), false, "school C in the same group still works");
  assert.deepEqual((await capsFor(pool, sp)).map((x) => x.school), [c.school.id]);
  assert.equal(await cutOff(op), true);
  // School C's apps still work for C's people; A's switched-on apps don't count.
  assert.equal(await appEnabledFor(pool, sp, "dino"), true);
  await pool.query(`update school_app set enabled = false where school_id = $1`, [c.school.id]);
  assert.equal(await appEnabledFor(pool, sp, "dino"), false);
});

test("while archived, its classes and people can't be switched back on one by one", async () => {
  const t = await fullSchool();
  const me = await account({ admin: true });
  await adminOp("admin.school.archive", { accountId: me.id, params: { id: t.school.id }, body: { confirm: true } });
  await assert.rejects(adminOp("admin.class.update", { accountId: me.id, params: { id: t.cls.id }, body: { status: "active" } }),
    (e) => e.status === 409 && e.code === "school_archived");
  await assert.rejects(adminOp("admin.membership.change", { accountId: me.id, params: { id: t.pupilM.id }, body: { action: "reinstate" } }),
    (e) => e.status === 409 && e.code === "school_archived");
  await assert.rejects(adminOp("admin.membership.create", { accountId: me.id, body: { person_id: t.other, school_id: t.school.id, role: "teacher" } }),
    (e) => e.status === 404);
  await assert.rejects(adminOp("admin.class.create", { accountId: me.id, body: { school_id: t.school.id, name: "8B" } }), (e) => e.status === 404);
  // Renaming a class is still fine.
  await adminOp("admin.class.update", { accountId: me.id, params: { id: t.cls.id }, body: { name: "7A old" } });
});

test("schools list hides archived schools unless asked; the connector list does too", async () => {
  const t = await school({ name: "Hidden Archive" });
  const me = await account({ admin: true });
  await adminOp("admin.school.archive", { accountId: me.id, params: { id: t.school.id }, body: { confirm: true } });
  const ids = async (status) => (await adminOp("admin.read.schools", { accountId: me.id, query: { q: t.school.name, status } })).schools.map((s) => s.id);
  assert.deepEqual(await ids(undefined), []);
  assert.deepEqual(await ids("archived"), [t.school.id]);
  assert.deepEqual(await ids("all"), [t.school.id]);
  await assert.rejects(adminOp("admin.read.schools", { accountId: me.id, query: { status: "gone" } }), (e) => e.status === 400);
});

test("site admin pages: Archive button on the Schools list, confirm page, then Unarchive from the archived list", async () => {
  const t = await fullSchool();
  const me = await session(await account({ admin: true }));
  const q = encodeURIComponent(t.school.name);
  const list = await (await get(`/admin?q=${q}`, me)).text();
  assert.match(list, new RegExp(`action="/admin/schools/${t.school.id}/archive"`));

  const ask = await post(`/admin/schools/${t.school.id}/archive`, me, { back: `/admin?q=${q}` });
  assert.equal(ask.status, 200);
  const askHtml = await ask.text();
  assert.match(askHtml, /Archive .*\?/);
  assert.match(askHtml, /1 class will be disabled/);
  assert.match(askHtml, /1 teacher, 1 pupil|1 pupil, 1 teacher/);
  assert.match(askHtml, /2 logins are in no other school/);
  assert.match(askHtml, /data agreement is not changed/);
  assert.match(askHtml, /name="confirm" value="yes"/);
  assert.equal((await one(`select status from school where id = $1`, [t.school.id])).status, "active");

  const done = await post(`/admin/schools/${t.school.id}/archive`, me, { back: `/admin?q=${q}`, confirm: "yes" });
  assert.equal(done.status, 303);
  assert.match(done.headers.get("location"), /^\/admin\?done=archived/);
  assert.equal((await one(`select status from school where id = $1`, [t.school.id])).status, "archived");
  const after = await (await get(`/admin?q=${q}`, me)).text();
  assert.doesNotMatch(after, new RegExp(`/admin/schools/${t.school.id}"`));
  assert.match(after, /Archived schools are hidden/);
  const archived = await (await get(`/admin?q=${q}&status=archived`, me)).text();
  assert.match(archived, new RegExp(`action="/admin/schools/${t.school.id}/unarchive"`));
  assert.match(archived, /Archived \d{4}-\d{2}-\d{2}/);
  const pageHtml = await (await get(`/admin/schools/${t.school.id}`, me)).text();
  assert.match(pageHtml, /Archived \d{4}-\d{2}-\d{2}\./);
  assert.match(pageHtml, /1 class and 2 memberships come back/);
  const again = await post(`/admin/schools/${t.school.id}/archive`, me, { confirm: "yes" });
  assert.equal(again.status, 409);

  const ask2 = await post(`/admin/schools/${t.school.id}/unarchive`, me, { back: `/admin/schools/${t.school.id}` });
  assert.match(await ask2.text(), /Unarchive .*\?[\s\S]*1 class and 2 memberships/);
  const back = await post(`/admin/schools/${t.school.id}/unarchive`, me, { back: `/admin/schools/${t.school.id}`, confirm: "yes" });
  assert.equal(back.status, 303);
  assert.equal(back.headers.get("location"), `/admin/schools/${t.school.id}`);
  assert.equal((await one(`select status from school where id = $1`, [t.school.id])).status, "active");
  // A "back" that leaves the site admin pages is ignored.
  const evil = await post(`/admin/schools/${t.school.id}/archive`, me, { back: "https://evil.example/", confirm: "yes" });
  assert.equal(evil.headers.get("location").startsWith("/admin?done=archived"), true);
});
