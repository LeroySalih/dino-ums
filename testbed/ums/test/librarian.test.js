// Librarian role (Leroy, Dec 10 2026): a staff role at a school, like a
// technician (no classes). It can be invited, added and ended like the other
// school roles, and shows in the context token as { r: "librarian", school }.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { web } = await import("../src/web.js");
const { siteAdmin } = await import("../src/siteadmin.js");
const { adminOp } = await import("../src/admin.js");
const { capsFor } = await import("../src/caps.js");
const { schoolAccess } = await import("../src/schools.js");
const { createInvitation, ROLES } = await import("../src/invitations.js");
const { createWebSession } = await import("../src/websession.js");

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

async function account({ admin = false } = {}) {
  return one(`insert into account (keycloak_sub, email, is_platform_admin) values ($1,$2,$3) returning *`,
    [randomUUID(), `lib${++n}-${Date.now()}@example.test`, admin]);
}
async function verifiedSchool() {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'SA') returning id`, [`Lib group ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification, rollout)
    values ($1,$2,$3,'SA','verified','pilot') returning *`, [g, `Library School ${n}`, `lib-${n}-${Date.now()}`]);
  return { groupId: g, school: s };
}
async function person(groupId) {
  const acc = await account();
  return (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Lena','Bookman') returning id`, [acc.id, groupId])).id;
}

test("a site admin can add a librarian; the token carries a staff capacity with no classes", async () => {
  const t = await verifiedSchool();
  const pe = await person(t.groupId);
  const me = await account({ admin: true });
  const r = await adminOp("admin.membership.create", { accountId: me.id, body: { person_id: pe, school_id: t.school.id, role: "librarian" } });
  assert.equal(r.membership.role, "librarian");
  assert.equal(r.membership.status, "active");

  const caps = await capsFor(pool, pe);
  assert.deepEqual(caps, [{ r: "librarian", school: t.school.id }]);

  const access = await schoolAccess(pool, { grp: t.groupId, caps }, t.school.id);
  assert.equal(access.role, "staff", "a librarian is staff at the school, not its admin");

  const list = await adminOp("admin.read.memberships", { accountId: me.id, query: { school_id: t.school.id, role: "librarian", status: "active" } });
  assert.ok(JSON.stringify(list).includes(pe), "memberships can be filtered by the librarian role");

  const ended = await adminOp("admin.membership.change", { accountId: me.id, params: { id: r.membership.membership_id }, body: { action: "end" } });
  assert.ok(ended);
  assert.deepEqual(await capsFor(pool, pe), []);
});

test("librarians can be invited", async () => {
  assert.ok(ROLES.includes("librarian"));
  const t = await verifiedSchool();
  const made = await createInvitation(pool, { schoolId: t.school.id, email: `librarian${++n}@lib.example.sa`, role: "librarian", actor: {} });
  const inv = await one(`select role from invitation where school_id = $1`, [t.school.id]);
  assert.ok(made);
  assert.equal(inv.role, "librarian");
});

test("the /admin pages offer Librarian when inviting, making a user and adding a role", async () => {
  const t = await verifiedSchool();
  const me = await account({ admin: true });
  let cookie;
  await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId: me.id });
  const get = async (path) => (await fetch(base + path, { headers: { cookie } })).text();
  const staff = await get(`/admin/schools/${t.school.id}?tab=staff`);
  assert.match(staff, /<option value="librarian">Librarian<\/option>/);
  const users = await get(`/admin/schools/${t.school.id}?tab=users`);
  assert.match(users, /<option value="librarian">Librarian<\/option>/);
  const pe = await person(t.groupId);
  const userPage = await get(`/admin/schools/${t.school.id}/users/${pe}`);
  assert.match(userPage, /<option value="librarian">Librarian<\/option>/);
});

test("a librarian's login shows to the site admin like other staff's", async () => {
  const t = await verifiedSchool();
  const pe = await person(t.groupId);
  const me = await account({ admin: true });
  await adminOp("admin.membership.create", { accountId: me.id, body: { person_id: pe, school_id: t.school.id, role: "librarian" } });
  const r = await adminOp("admin.read.person_login", { accountId: me.id, params: { id: pe } });
  assert.match(JSON.stringify(r), /lib\d+-\d+@example\.test/, "the login is shown for staff");
  const many = await adminOp("admin.read.person_logins", { accountId: me.id, body: { person_ids: [pe] } });
  assert.equal(many.logins.length, 1);
});
