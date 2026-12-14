// Roles per school (Leroy, Dec 14 2026; src/schoolroles.js, migration 023).
// Each school has its own list of roles. Every school starts with all of them;
// only listed roles can be given; taking a role off ends it for everyone there.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { web } = await import("../src/web.js");
const { siteAdmin } = await import("../src/siteadmin.js");
const { adminOp } = await import("../src/admin.js");
const { capsFor } = await import("../src/caps.js");
const { createInvitation } = await import("../src/invitations.js");
const { joinClass } = await import("../src/classes.js");
const { createWebSession } = await import("../src/websession.js");
const { schoolRoles, setSchoolRoles, SCHOOL_ROLES } = await import("../src/schoolroles.js");

let base, server, n = 0;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];

before(async () => {
  await migrate({ log: () => {} });
  const app = express();
  app.use(web);
  app.use(siteAdmin);
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await pool.end(); });

const account = ({ admin = false } = {}) => one(`insert into account (keycloak_sub, email, is_platform_admin) values ($1,$2,$3) returning *`,
  [randomUUID(), `sr${++n}-${Date.now()}@example.test`, admin]);

/** A verified school with an agreement, one class, and a person per role (all active). */
async function school() {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'SA') returning id`, [`Roles group ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification, rollout)
    values ($1,$2,$3,'SA','verified','pilot') returning *`, [g, `Roles School ${n}`, `sr-${n}-${Date.now()}`]);
  const cls = await one(`insert into class (school_id, group_id, name, code, join_code, join_policy) values ($1,$2,'7A','7A',$3,'open') returning *`,
    [s.id, g, `SR${String(n).padStart(4, "0")}${Date.now() % 100}`]);
  const people = {};
  for (const role of SCHOOL_ROLES) {
    const acc = await account();
    const pe = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Rae','Example') returning id`, [acc.id, g])).id;
    await pool.query(`insert into membership (person_id, school_id, role, status, started_at) values ($1,$2,$3,'active',now())`, [pe, s.id, role]);
    if (role === "teacher" || role === "pupil") await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,$3,'active')`, [cls.id, pe, role]);
    people[role] = { account: acc, personId: pe };
  }
  return { groupId: g, school: s, cls, people };
}
async function session(acc) {
  let cookie;
  const { csrf } = await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId: acc.id });
  return { cookie, csrf };
}
const get = async (path, who) => (await fetch(base + path, { headers: { cookie: who.cookie } })).text();
const post = (path, who, fields) => fetch(base + path, { method: "post", redirect: "manual",
  headers: { cookie: who.cookie, "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams([["csrf", who.csrf], ...fields]) });
const status = async (personId, schoolId, role) => (await one(
  `select status from membership where person_id = $1 and school_id = $2 and role = $3 order by started_at desc nulls last limit 1`, [personId, schoolId, role]))?.status;

test("every school, old or new, starts with all five roles", async () => {
  const t = await school();
  assert.deepEqual(await schoolRoles(pool, t.school.id), ["school_admin", "teacher", "technician", "librarian", "pupil"]);
  // Older schools got their roles from the migration; none is left without a list.
  const missing = await one(`select count(*)::int n from school s where not exists (select 1 from school_role r where r.school_id = s.id and r.role = 'school_admin')`);
  assert.equal(missing.n, 0, "every school has a role list");
});

test("site admin op: taking a role off previews first, then ends it for everyone and withdraws its invitations", async () => {
  const t = await school();
  const me = await account({ admin: true });
  await createInvitation(pool, { schoolId: t.school.id, email: `tech${++n}@example.test`, role: "technician", actor: {} });
  const keep = ["school_admin", "teacher", "librarian", "pupil"];

  const preview = await adminOp("admin.school_roles.set", { accountId: me.id, params: { id: t.school.id }, body: { roles: keep } });
  assert.equal(preview.needs_confirm, true);
  assert.deepEqual(preview.removed, ["technician"]);
  assert.deepEqual(preview.ends, [{ role: "technician", memberships: 1, active: 1, invitations: 1 }]);
  assert.equal(await status(t.people.technician.personId, t.school.id, "technician"), "active", "a preview changes nothing");

  const r = await adminOp("admin.school_roles.set", { accountId: me.id, params: { id: t.school.id }, body: { roles: keep, confirm: true } });
  assert.deepEqual(r.roles, keep);
  assert.equal(r.memberships_ended, 1);
  assert.equal(r.invitations_withdrawn, 1);
  assert.equal(await status(t.people.technician.personId, t.school.id, "technician"), "left");
  assert.deepEqual(await capsFor(pool, t.people.technician.personId), [], "their token has no technician cap any more");
  assert.equal(await status(t.people.teacher.personId, t.school.id, "teacher"), "active", "other roles are untouched");

  const read = await adminOp("admin.read.school", { accountId: me.id, params: { id: t.school.id } });
  assert.deepEqual(read.roles, keep);
  const audit = await one(`select after from audit_log where action = 'school.roles.set' and target_id = $1`, [t.school.id]);
  assert.equal(audit.after.memberships_ended, 1);
});

test("a role the school doesn't use can't be given: membership, new user, invitation, or straight into the table", async () => {
  const t = await school();
  const me = await account({ admin: true });
  await tx((db) => setSchoolRoles(db, { schoolId: t.school.id, roles: ["school_admin", "teacher", "pupil"] }));
  await assert.rejects(adminOp("admin.membership.create", { accountId: me.id, body: { person_id: t.people.teacher.personId, school_id: t.school.id, role: "librarian" } }),
    (e) => e.code === "role_not_used" && /librarian/.test(e.message));
  await assert.rejects(createInvitation(pool, { schoolId: t.school.id, email: `lib${++n}@example.test`, role: "librarian", actor: {} }), (e) => e.code === "role_not_used");
  await assert.rejects(pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'technician','active')`, [t.people.teacher.personId, t.school.id]),
    /doesn't use the technician role/);
  // Switching it back on lets it be given again (but gives it back to no one).
  await tx((db) => setSchoolRoles(db, { schoolId: t.school.id, roles: ["school_admin", "teacher", "pupil", "librarian"] }));
  assert.equal(await status(t.people.librarian.personId, t.school.id, "librarian"), "left");
  const r = await adminOp("admin.membership.create", { accountId: me.id, body: { person_id: t.people.teacher.personId, school_id: t.school.id, role: "librarian" } });
  assert.equal(r.membership.role, "librarian");
});

test("school admin always stays on", async () => {
  const t = await school();
  const r = await tx((db) => setSchoolRoles(db, { schoolId: t.school.id, roles: ["teacher"] }));
  assert.deepEqual(r.roles, ["school_admin", "teacher"]);
  assert.equal(await status(t.people.school_admin.personId, t.school.id, "school_admin"), "active");
  await assert.rejects(pool.query(`delete from school_role where school_id = $1 and role = 'school_admin'`, [t.school.id]), /always used/);
  await assert.rejects(tx((db) => setSchoolRoles(db, { schoolId: t.school.id, roles: ["teacher", "janitor"] })), (e) => e.code === "bad_role");
});

test("switching off pupil and teacher takes those people out of their classes, and the join code stops working", async () => {
  const t = await school();
  await tx((db) => setSchoolRoles(db, { schoolId: t.school.id, roles: ["school_admin", "technician", "librarian"] }));
  const places = (await pool.query(`select role, status from class_member where class_id = $1 order by role`, [t.cls.id])).rows;
  assert.deepEqual(places, [{ role: "pupil", status: "left" }, { role: "teacher", status: "left" }]);
  const acc = await account();
  await assert.rejects(tx((db) => joinClass(db, { account: acc, joinCode: t.cls.join_code, via: "ums" })), (e) => e.code === "role_not_used");
});

test("site admin pages: a Roles tab, and only the school's roles in Add a role, Make a user and staff invitations", async () => {
  const t = await school();
  const me = await session(await account({ admin: true }));
  const tab = await get(`/admin/schools/${t.school.id}?tab=roles`, me);
  assert.match(tab, /<h2>Roles<\/h2>/);
  assert.match(tab, /name="role" value="school_admin" checked disabled/);

  // Untick librarian: a check page first, then saved.
  const keep = ["teacher", "technician", "pupil"].map((r) => ["role", r]);
  const ask = await post(`/admin/schools/${t.school.id}/roles`, me, keep);
  assert.equal(ask.status, 200);
  assert.match(await ask.text(), /Switch off Librarian: 1 person loses it/);
  assert.equal(await status(t.people.librarian.personId, t.school.id, "librarian"), "active");
  const done = await post(`/admin/schools/${t.school.id}/roles`, me, [...keep, ["confirm", "yes"]]);
  assert.equal(done.status, 303);
  assert.equal(await status(t.people.librarian.personId, t.school.id, "librarian"), "left");

  const staff = await get(`/admin/schools/${t.school.id}?tab=staff`, me);
  assert.doesNotMatch(staff, /<option value="librarian">/);
  assert.match(staff, /<option value="technician">/);
  const users = await get(`/admin/schools/${t.school.id}?tab=users`, me);
  assert.doesNotMatch(users.split("u_rolef")[0], /<option value="librarian">/, "Make a user offers only the school's roles");
  const userPage = await get(`/admin/schools/${t.school.id}/users/${t.people.teacher.personId}`, me);
  assert.doesNotMatch(userPage, /<option value="librarian">/);
  assert.match(userPage, /<option value="technician">/);
});

test("the school admin's page lists the roles and asks before switching one off", async () => {
  const t = await school();
  const admin = await session(t.people.school_admin.account);
  const page = await get(`/school/${t.school.id}`, admin);
  assert.match(page, /<h2 id="roles">Roles<\/h2>/);
  const keep = ["teacher", "librarian", "pupil"].map((r) => ["role", r]);
  const ask = await post(`/school/${t.school.id}/roles`, admin, keep);
  assert.match(await ask.text(), /Switch off Technician: 1 person loses it/);
  assert.equal(await status(t.people.technician.personId, t.school.id, "technician"), "active");
  const done = await post(`/school/${t.school.id}/roles`, admin, [...keep, ["confirm", "yes"]]);
  assert.equal(done.status, 303);
  assert.equal(await status(t.people.technician.personId, t.school.id, "technician"), "left");
  assert.deepEqual(await schoolRoles(pool, t.school.id), ["school_admin", "teacher", "librarian", "pupil"]);

  const teacher = await session(t.people.teacher.account);
  assert.equal((await post(`/school/${t.school.id}/roles`, teacher, [["role", "teacher"], ["confirm", "yes"]])).status, 403, "teachers can't change the list");
});
