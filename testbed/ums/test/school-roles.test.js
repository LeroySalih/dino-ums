// Roles per school (Leroy, Dec 14-15 2026; src/schoolroles.js, migration 023).
// Each school has its own roles: the five standard ones to start with, plus its
// own. Roles can be added, renamed, archived and restored at school level; only
// roles in use can be given; archiving a role ends it for everyone there.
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
const { schoolAccess } = await import("../src/schools.js");
const { createInvitation } = await import("../src/invitations.js");
const { joinClass } = await import("../src/classes.js");
const { createWebSession } = await import("../src/websession.js");
const { addSchoolRole, archiveSchoolRole, copySchoolRoles, renameSchoolRole, restoreSchoolRole, schoolRoleList, schoolRoles, setSchoolRoles, SCHOOL_ROLES } = await import("../src/schoolroles.js");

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

test("every school, old or new, starts with all six roles", async () => {
  const t = await school();
  assert.deepEqual(await schoolRoles(pool, t.school.id), ["school_admin", "teacher", "year_leader", "technician", "librarian", "pupil"]);
  // Older schools got their roles from the migration; none is left without a list.
  const missing = await one(`select count(*)::int n from school s where not exists (select 1 from school_role r where r.school_id = s.id and r.role = 'school_admin')`);
  assert.equal(missing.n, 0, "every school has a role list");
});

test("site admin op: taking a role off previews first, then ends it for everyone and withdraws its invitations", async () => {
  const t = await school();
  const me = await account({ admin: true });
  await createInvitation(pool, { schoolId: t.school.id, email: `tech${++n}@example.test`, role: "technician", actor: {} });
  const keep = ["school_admin", "teacher", "year_leader", "librarian", "pupil"];

  const preview = await adminOp("admin.school_roles.set", { accountId: me.id, params: { id: t.school.id }, body: { roles: keep } });
  assert.equal(preview.needs_confirm, true);
  assert.deepEqual(preview.removed, ["technician"]);
  assert.deepEqual(preview.ends, [{ role: "technician", label: "Technician", memberships: 1, active: 1, invitations: 1 }]);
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
    /doesn't use the Technician role/);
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
  await assert.rejects(pool.query(`update school_role set archived_at = now() where school_id = $1 and role = 'school_admin'`, [t.school.id]), /always used/);
  await assert.rejects(pool.query(`delete from school_role where school_id = $1 and role = 'teacher'`, [t.school.id]), /archived, not deleted/);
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

test("site admin Roles tab: add, rename, archive (asks first) and restore; only roles in use are offered", async () => {
  const t = await school();
  const me = await session(await account({ admin: true }));
  const tab = await get(`/admin/schools/${t.school.id}?tab=roles`, me);
  assert.match(tab, /<h2>Roles<\/h2>/);
  assert.match(tab, /Always in use/);
  assert.doesNotMatch(tab, /roles\/school_admin\/archive/, "school admin has no archive button");

  // Add, then rename.
  assert.equal((await post(`/admin/schools/${t.school.id}/roles/add`, me, [["label", "Exams officer"]])).status, 303);
  assert.ok((await schoolRoles(pool, t.school.id)).includes("custom_exams_officer"));
  assert.equal((await post(`/admin/schools/${t.school.id}/roles/librarian/rename`, me, [["label", "Learning resources lead"]])).status, 303);
  const renamed = await get(`/admin/schools/${t.school.id}?tab=roles`, me);
  assert.match(renamed, /value="Learning resources lead"/);
  assert.match(renamed, /Standard \(Librarian\)/);

  // Archive asks first, then ends the role for its holder.
  const ask = await post(`/admin/schools/${t.school.id}/roles/librarian/archive`, me, []);
  assert.equal(ask.status, 200);
  assert.match(await ask.text(), /Archive Learning resources lead: 1 person loses it/);
  assert.equal(await status(t.people.librarian.personId, t.school.id, "librarian"), "active");
  assert.equal((await post(`/admin/schools/${t.school.id}/roles/librarian/archive`, me, [["confirm", "yes"]])).status, 303);
  assert.equal(await status(t.people.librarian.personId, t.school.id, "librarian"), "left");

  const staff = await get(`/admin/schools/${t.school.id}?tab=staff`, me);
  assert.doesNotMatch(staff, /<option value="librarian">/);
  assert.match(staff, /<option value="custom_exams_officer">Exams officer<\/option>/);
  const userPage = await get(`/admin/schools/${t.school.id}/users/${t.people.teacher.personId}`, me);
  assert.doesNotMatch(userPage, /<option value="librarian">/);
  assert.match(userPage, /<option value="custom_exams_officer">Exams officer<\/option>/);

  // Restore: in use again, but the librarian doesn't get it back.
  assert.equal((await post(`/admin/schools/${t.school.id}/roles/librarian/restore`, me, [])).status, 303);
  assert.ok((await schoolRoles(pool, t.school.id)).includes("librarian"));
  assert.equal(await status(t.people.librarian.personId, t.school.id, "librarian"), "left");
});

test("a school's own role: staff with no classes, its name in the token, renamed without changing its key", async () => {
  const t = await school();
  const me = await account({ admin: true });
  const added = await adminOp("admin.school_role.add", { accountId: me.id, params: { id: t.school.id }, body: { label: "House leader" } });
  assert.equal(added.role, "custom_house_leader");
  await assert.rejects(adminOp("admin.school_role.add", { accountId: me.id, params: { id: t.school.id }, body: { label: "house LEADER" } }), (e) => e.code === "role_name_taken");
  await assert.rejects(adminOp("admin.school_role.rename", { accountId: me.id, params: { id: t.school.id, role: "teacher" }, body: { label: "House leader" } }), (e) => e.code === "role_name_taken");

  const m = await adminOp("admin.membership.create", { accountId: me.id, body: { person_id: t.people.technician.personId, school_id: t.school.id, role: added.role } });
  assert.equal(m.membership.role, "custom_house_leader");
  const caps = await capsFor(pool, t.people.technician.personId);
  assert.deepEqual(caps.find((c) => c.r === "custom_house_leader"), { r: "custom_house_leader", school: t.school.id, name: "House leader" });
  const yl = await account();
  const ylPerson = (await one(`insert into person (account_id, group_id, given_name) values ($1,$2,'Yan') returning id`, [yl.id, t.groupId])).id;
  await adminOp("admin.membership.create", { accountId: me.id, body: { person_id: ylPerson, school_id: t.school.id, role: added.role } });
  const access = await schoolAccess(pool, { grp: t.groupId, caps: await capsFor(pool, ylPerson) }, t.school.id);
  assert.equal(access.role, "staff", "a school's own role counts as staff");

  await adminOp("admin.school_role.rename", { accountId: me.id, params: { id: t.school.id, role: added.role }, body: { label: "Head of year" } });
  const after = (await capsFor(pool, t.people.technician.personId)).find((c) => c.r === "custom_house_leader");
  assert.equal(after.name, "Head of year", "renaming keeps the key; only the name changes");
  // A standard role renamed keeps its key and caps; a blank name puts the standard name back.
  await renameSchoolRole(pool, { schoolId: t.school.id, role: "teacher", label: "Tutor" });
  assert.deepEqual((await capsFor(pool, t.people.teacher.personId))[0].r, "teacher");
  const list = await adminOp("admin.read.school_roles", { accountId: me.id, params: { id: t.school.id } });
  assert.equal(list.roles.find((r) => r.role === "teacher").label, "Tutor");
  await renameSchoolRole(pool, { schoolId: t.school.id, role: "teacher", label: "" });
  assert.equal((await schoolRoleList(pool, t.school.id)).find((r) => r.role === "teacher").label, "Teacher");
  await assert.rejects(renameSchoolRole(pool, { schoolId: t.school.id, role: added.role, label: " " }), (e) => e.status === 400);

  // Invited by its name; archived like any other role.
  const inv = await createInvitation(pool, { schoolId: t.school.id, email: `hoy${++n}@example.test`, role: added.role, actor: {} });
  assert.equal(inv.invitation.role, added.role);
  const preview = await adminOp("admin.school_role.archive", { accountId: me.id, params: { id: t.school.id, role: added.role }, body: {} });
  assert.deepEqual(preview.ends, [{ role: added.role, label: "Head of year", memberships: 2, active: 2, invitations: 1 }]);
  await adminOp("admin.school_role.archive", { accountId: me.id, params: { id: t.school.id, role: added.role }, body: { confirm: true } });
  assert.ok(!(await capsFor(pool, t.people.technician.personId)).some((c) => c.r === added.role));
  await assert.rejects(adminOp("admin.school_role.archive", { accountId: me.id, params: { id: t.school.id, role: "school_admin" }, body: { confirm: true } }), (e) => e.status === 409);
  await adminOp("admin.school_role.restore", { accountId: me.id, params: { id: t.school.id, role: added.role } });
  assert.ok((await schoolRoles(pool, t.school.id)).includes(added.role));
});

test("a test school copies the real school's roles: its own roles, names and archived ones", async () => {
  const real = await school(), copy = await school();
  await tx(async (db) => {
    await addSchoolRole(db, { schoolId: real.school.id, label: "Exams officer" });
    await renameSchoolRole(db, { schoolId: real.school.id, role: "technician", label: "Lab technician" });
    await archiveSchoolRole(db, { schoolId: real.school.id, role: "librarian" });
    await copySchoolRoles(db, { from: real.school.id, to: copy.school.id });
  });
  const strip = (l) => l.map((r) => [r.role, r.label, r.archived]);
  assert.deepEqual(strip(await schoolRoleList(pool, copy.school.id)), strip(await schoolRoleList(pool, real.school.id)));
  assert.equal(await status(copy.people.librarian.personId, copy.school.id, "librarian"), "left");
  await tx((db) => restoreSchoolRole(db, { schoolId: real.school.id, role: "librarian" }));
});

test("the school admin's page: add, rename, archive (asks first) and restore", async () => {
  const t = await school();
  const admin = await session(t.people.school_admin.account);
  const page = await get(`/school/${t.school.id}?section=roles`, admin);
  assert.match(page, /<h2 id="roles">Roles<\/h2>/);
  const added = await post(`/school/${t.school.id}/roles/add`, admin, [["label", "Exams officer"]]);
  assert.equal(added.status, 303);
  assert.equal(added.headers.get("location"), `/school/${t.school.id}?section=roles&done=role_added`, "back to the roles section");
  assert.equal((await post(`/school/${t.school.id}/roles/technician/rename`, admin, [["label", "Lab technician"]])).status, 303);
  assert.match(await get(`/school/${t.school.id}?section=roles`, admin), /value="Lab technician"/);
  const ask = await post(`/school/${t.school.id}/roles/technician/archive`, admin, []);
  assert.match(await ask.text(), /Archive Lab technician: 1 person loses it/);
  assert.equal(await status(t.people.technician.personId, t.school.id, "technician"), "active");
  assert.equal((await post(`/school/${t.school.id}/roles/technician/archive`, admin, [["confirm", "yes"]])).status, 303);
  assert.equal(await status(t.people.technician.personId, t.school.id, "technician"), "left");
  assert.deepEqual(await schoolRoles(pool, t.school.id), ["school_admin", "teacher", "year_leader", "librarian", "pupil", "custom_exams_officer"]);
  assert.equal((await post(`/school/${t.school.id}/roles/technician/restore`, admin, [])).status, 303);
  assert.ok((await schoolRoles(pool, t.school.id)).includes("technician"));
  assert.equal((await post(`/school/${t.school.id}/roles/school_admin/archive`, admin, [["confirm", "yes"]])).status, 409);

  const teacher = await session(t.people.teacher.account);
  assert.equal((await post(`/school/${t.school.id}/roles/add`, teacher, [["label", "Sneaky"]])).status, 403, "teachers can't change the roles");
});
