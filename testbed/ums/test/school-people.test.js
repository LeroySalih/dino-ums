// A school admin looks after the school's staff and classes on UMS's own pages
// (Leroy, Dec 16 and 30 2026; src/schoolpeople.js, src/schoolpeoplepages.js,
// migration 061): invite with classes, change, archive, restore.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { web } = await import("../src/web.js");
const { signup } = await import("../src/signup.js");
const { createWebSession } = await import("../src/websession.js");
const { capsFor } = await import("../src/caps.js");
const { archiveSchool, unarchiveSchool } = await import("../src/archive.js");
const { archiveSchoolRole } = await import("../src/schoolroles.js");
const { planJobs } = await import("../src/retentionjobs.js");
const inv = await import("../src/invitations.js");
const sp = await import("../src/schoolpeople.js");
const mailer = await import("../src/mailer.js");
const { _setInstallation, installation } = await import("../src/installation.js");
const { schoolFlowsOn } = await import("./flows.mjs");

let base, server, n = 0, mails = [], canSend = true;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
before(async () => {
  await migrate({ log: () => {} });
  await schoolFlowsOn(pool);
  mailer._setSender(async (m) => { if (!canSend) return false; mails.push(m); return true; });
  const app = express();
  app.use(web);
  app.use("/signup", signup);
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { mailer._setSender(null); server?.close(); await pool.end(); });
beforeEach(() => { mails = []; canSend = true; });

const account = (email = `sp${++n}-${Date.now()}@example.test`) => one(`insert into account (keycloak_sub, email, display_name) values ($1,$2,'New Person') returning *`, [randomUUID(), email]);

async function school({ verified = true, agreement = true } = {}) {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'GB') returning id`, [`SP group ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification, rollout) values ($1,$2,$3,'GB',$4,'school_wide') returning *`,
    [g, `SP School ${n}`, `sp-${n}-${Date.now()}`, verified ? "verified" : "unverified"]);
  if (agreement) await pool.query(`insert into school_agreement (group_id, version, method, signer_name, signer_role) values ($1,'t','recorded','X','Head')`, [g]);
  const mk = async (role, given, family = "Example") => {
    const acc = await account();
    const pe = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,$3,$4) returning id`, [acc.id, g, given, family])).id;
    await pool.query(`insert into membership (person_id, school_id, role, status, started_at) values ($1,$2,$3,'active',now())`, [pe, s.id, role]);
    return { account: acc, personId: pe };
  };
  const cls = (code, status = "active") => one(`insert into class (school_id, group_id, name, code, join_code, status) values ($1,$2,$3,$4,$5,$6) returning *`,
    [s.id, g, `Class ${code}`, code, randomUUID().slice(0, 8).toUpperCase(), status]);
  const admin = await mk("school_admin", "Ada"), teacher = await mk("teacher", "Tom");
  return { groupId: g, school: s, mk, cls, admin, teacher, actor: { accountId: admin.account.id, personId: admin.personId, capacity: `school_admin:school:${s.id}`, via: "ums" } };
}
async function session(who) {
  let cookie;
  const { csrf } = await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId: who.account.id });
  return { cookie, csrf };
}
const get = (path, who) => fetch(base + path, { redirect: "manual", headers: { cookie: who.cookie } });
const html = async (path, who) => (await get(path, who)).text();
const post = (path, who, fields = []) => fetch(base + path, { method: "post", redirect: "manual",
  headers: { cookie: who.cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams([["csrf", who.csrf], ...fields]) });
const teaches = async (personId) => (await pool.query(`select c.code from class_member cm join class c on c.id = cm.class_id where cm.person_id = $1 and cm.role = 'teacher' and cm.status = 'active' order by 1`, [personId])).rows.map((r) => r.code);
const roleNow = async (personId, schoolId) => (await pool.query(`select role from membership where person_id = $1 and school_id = $2 and status = 'active' order by 1`, [personId, schoolId])).rows.map((r) => r.role);
const accept = (invitationId, acc) => tx((db) => inv.acceptInvitation(db, { invitationId, account: acc, via: "ums" }));
const openInvite = (email) => one(`select * from invitation where email = $1 and accepted_at is null and revoked_at is null`, [email]);

test("an admin invites a teacher with classes: the email and the accept page list them, and accepting puts the teacher in them", async () => {
  const t = await school(), me = await session(t.admin);
  const a = await t.cls("26-6H"), b = await t.cls("26-7A"), c = await t.cls("26-8B");
  const form = await html(`/school/${t.school.id}/staff/invite`, me);
  assert.match(form, /data-filter-rows="pick-classes"/, "classes are found with a text box");
  assert.doesNotMatch(form, /<select/, "never a dropdown");
  const email = `new${++n}-${Date.now()}@example.test`;
  const r = await post(`/school/${t.school.id}/staff/invite`, me, [["email", email], ["role", "teacher"], ["class", a.id], ["class", b.id], ["class", c.id]]);
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), `/school/${t.school.id}?section=staff&done=invited`);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, email);
  assert.match(mails[0].text, /You will teach these classes:\n- 26-6H · Class 26-6H\n- 26-7A · Class 26-7A\n- 26-8B/);
  const page = await (await fetch(/\S+\/signup\/invite\/(\S+)/.exec(mails[0].text)[0].replace(/^https?:\/\/[^/]+/, base))).text();
  assert.match(page, /You will teach: 26-6H · Class 26-6H, 26-7A/);
  const list = await html(`/school/${t.school.id}?section=staff`, me);
  assert.equal(list.match(/<table>/g).length, list.match(/class="lg-tablewrap sp-acts"/g).length, "the buttons of every table stay on screen on a phone (admin.css)");
  assert.ok(list.includes(email) && list.includes("26-6H"), "waiting invitation shows with its classes");
  // A class archived before the teacher accepts is left out.
  await tx((db) => sp.setClassArchived(db, { schoolId: t.school.id, classId: c.id, archived: true, actor: t.actor }));
  const i = await openInvite(email);
  const joined = await accept(i.id, await account(email));
  assert.deepEqual(await teaches(joined.person_id), ["26-6H", "26-7A"]);
  assert.deepEqual((await capsFor(pool, joined.person_id)).find((x) => x.r === "teacher").classes.sort(), [a.id, b.id].sort());
  const log = await one(`select after from audit_log where action = 'invitation.create' and target_id = $1`, [i.id]);
  assert.ok(!JSON.stringify(log.after).includes(email), "the audit log never holds the address");
});

test("someone already on the staff is invited the same way to be given more classes, and keeps the ones they have", async () => {
  const t = await school(), me = await session(t.admin);
  const a = await t.cls("A1"), b = await t.cls("B1");
  await tx((db) => sp.updateStaff(db, { schoolId: t.school.id, personId: t.teacher.personId, given: "Tom", family: "Example", classIds: [a.id], actor: t.actor }));
  const again = await post(`/school/${t.school.id}/staff/invite`, me, [["email", t.teacher.account.email], ["role", "teacher"]]);
  assert.equal(again.status, 409, "with no classes there is nothing to add");
  assert.equal((await post(`/school/${t.school.id}/staff/invite`, me, [["email", t.teacher.account.email], ["role", "teacher"], ["class", b.id]])).status, 303);
  await accept((await openInvite(t.teacher.account.email)).id, t.teacher.account);
  assert.deepEqual(await teaches(t.teacher.personId), ["A1", "B1"]);
  assert.equal((await one(`select count(*)::int as n from membership where person_id = $1`, [t.teacher.personId])).n, 1);
});

test("a refused invitation shows the form again as typed; a class of another school, or for a role that doesn't teach, is refused", async () => {
  const t = await school(), other = await school(), me = await session(t.admin);
  const mine = await t.cls("OK1"), foreign = await other.cls("XX1");
  const bad = await post(`/school/${t.school.id}/staff/invite`, me, [["email", "not-an-email"], ["role", "teacher"], ["class", mine.id]]);
  assert.equal(bad.status, 400);
  const body = await bad.text();
  assert.match(body, /does not look right/);
  assert.match(body, /value="not-an-email"/);
  assert.match(body, new RegExp(`value="${mine.id}" checked`));
  assert.equal((await post(`/school/${t.school.id}/staff/invite`, me, [["email", "a@example.test"], ["class", foreign.id]])).status, 400);
  assert.equal((await post(`/school/${t.school.id}/staff/invite`, me, [["email", "a@example.test"], ["role", "librarian"], ["class", mine.id]])).status, 400);
  assert.equal(mails.length, 0);
});

test("a waiting invitation can have its classes changed and be sent again (the old link stops), or be withdrawn", async () => {
  const t = await school(), me = await session(t.admin);
  const a = await t.cls("C1"), b = await t.cls("C2");
  const email = `wait${++n}-${Date.now()}@example.test`;
  await post(`/school/${t.school.id}/staff/invite`, me, [["email", email], ["class", a.id]]);
  const first = await openInvite(email);
  assert.match(await html(`/school/${t.school.id}/staff/invitations/${first.id}`, me), new RegExp(`value="${a.id}" checked`));
  assert.equal((await post(`/school/${t.school.id}/staff/invitations/${first.id}`, me, [["class", b.id]])).status, 303);
  assert.equal(mails.length, 2);
  assert.match(mails[1].text, /this class:\n- C2/);
  const second = await openInvite(email);
  assert.notEqual(second.id, first.id);
  await assert.rejects(accept(first.id, await account()), { code: "invitation_gone" });
  const ask = await post(`/school/${t.school.id}/staff/invitations/${second.id}/withdraw`, me);
  assert.match(await ask.text(), /Withdraw the invitation\?/);
  assert.ok(await openInvite(email), "nothing changes before the yes");
  assert.equal((await post(`/school/${t.school.id}/staff/invitations/${second.id}/withdraw`, me, [["confirm", "yes"]])).status, 303);
  assert.equal(await openInvite(email), undefined);
});

test("when UMS can't send email the admin gets the link to pass on, once", async () => {
  const t = await school(), me = await session(t.admin);
  canSend = false;
  const r = await post(`/school/${t.school.id}/staff/invite`, me, [["email", `link${++n}@example.test`]]);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /Send this link yourself[\s\S]*\/signup\/invite\//);
});

test("an unverified school's admin can't invite staff or make classes (rule 25), and School off stops invitations", async () => {
  const t = await school({ verified: false }), me = await session(t.admin);
  assert.match(await html(`/school/${t.school.id}?section=staff`, me), /still checking your school/);
  assert.equal((await post(`/school/${t.school.id}/staff/invite`, me, [["email", "x@example.test"]])).status, 403);
  assert.equal((await post(`/school/${t.school.id}/class-list/new`, me, [["name", "7A"]])).status, 403);
  assert.equal((await one(`select count(*)::int as n from class where school_id = $1`, [t.school.id])).n, 0);
  const ok = await school(), them = await session(ok.admin), was = installation();
  _setInstallation({ ...was, school: false });
  try {
    assert.match(await html(`/school/${ok.school.id}?section=staff`, them), /Invitations are switched off/);
    assert.equal((await post(`/school/${ok.school.id}/staff/invite`, them, [["email", "x@example.test"]])).status, 403);
  } finally { _setInstallation(was); }
  assert.equal(mails.length, 0);
});

test("only this school's admins get in: not its teachers, not another school's admin, and no id from another school works", async () => {
  const t = await school(), other = await school();
  const cls = await t.cls("P1"), theirs = await other.cls("P2");
  const teacher = await session(t.teacher), stranger = await session(other.admin), me = await session(t.admin);
  const paths = ["/staff/invite", `/staff/${t.teacher.personId}`, "/class-list/new", `/class-list/${cls.id}`];
  for (const who of [teacher, stranger]) {
    for (const p of paths) {
      assert.equal((await get(`/school/${t.school.id}${p}`, who)).status, 403, p);
      assert.equal((await post(`/school/${t.school.id}${p}`, who, [["name", "Hijack"], ["confirm", "yes"]])).status, 403, p);
    }
    for (const p of [`/staff/${t.teacher.personId}/archive`, `/staff/${t.teacher.personId}/restore`, `/class-list/${cls.id}/archive`, `/class-list/${cls.id}/restore`]) {
      assert.equal((await post(`/school/${t.school.id}${p}`, who, [["confirm", "yes"]])).status, 403, p);
    }
  }
  // An admin using their own school's address with someone else's ids.
  for (const p of [`/staff/${other.teacher.personId}`, `/staff/${other.teacher.personId}/archive`, `/staff/${other.teacher.personId}/restore`,
    `/class-list/${theirs.id}`, `/class-list/${theirs.id}/archive`, `/class-list/${theirs.id}/restore`, `/staff/invitations/${randomUUID()}`, "/staff/not-an-id", "/class-list/not-an-id"]) {
    assert.equal((await post(`/school/${t.school.id}${p}`, me, [["confirm", "yes"], ["name", "Hijack"], ["given_name", "H"], ["family_name", "J"]])).status, 404, p);
  }
  assert.equal((await one(`select name from class where id = $1`, [theirs.id])).name, "Class P2");
  assert.deepEqual(await roleNow(other.teacher.personId, other.school.id), ["teacher"]);
  const noCsrf = await fetch(`${base}/school/${t.school.id}/class-list/new`, { method: "post", headers: { cookie: me.cookie, "content-type": "application/x-www-form-urlencoded" }, body: "name=X" });
  assert.equal(noCsrf.status, 403);
});

test("a pupil never shows on the staff page and can't be archived as staff", async () => {
  const t = await school(), me = await session(t.admin), pupil = await t.mk("pupil", "Pip", "Hidden");
  assert.doesNotMatch(await html(`/school/${t.school.id}?section=staff`, me), /Pip/);
  assert.equal((await post(`/school/${t.school.id}/staff/${pupil.personId}/archive`, me, [["confirm", "yes"]])).status, 404);
  assert.deepEqual(await roleNow(pupil.personId, t.school.id), ["pupil"]);
  const c = await t.cls("PU1");
  assert.equal((await post(`/school/${t.school.id}/class-list/${c.id}`, me, [["name", "PU1"], ["teacher", pupil.personId]])).status, 400, "nor be made a class's teacher");
});

test("editing a teacher changes their name and classes; unticking takes them out", async () => {
  const t = await school(), me = await session(t.admin);
  const a = await t.cls("E1"), b = await t.cls("E2");
  const path = `/school/${t.school.id}/staff/${t.teacher.personId}`;
  const kc = []; // the login's own name in Keycloak follows
  await tx((db) => sp.updateStaff(db, { schoolId: t.school.id, personId: t.teacher.personId, given: "Tomas", family: "Sample", classIds: [a.id], actor: t.actor,
    kc: { setNames: async (id, v) => kc.push([id, v]) } }));
  assert.deepEqual(kc, [[t.teacher.account.keycloak_sub, { firstName: "Tomas", lastName: "Sample" }]]);
  assert.equal((await one(`select given_name from person where id = $1`, [t.teacher.personId])).given_name, "Tomas");
  assert.equal((await post(path, me, [["given_name", "Tomas"], ["family_name", "Sample"], ["classes_shown", "yes"], ["class", b.id]])).status, 303);
  assert.deepEqual(await teaches(t.teacher.personId), ["E2"]);
  const blank = await post(path, me, [["given_name", ""], ["family_name", "Sample"], ["classes_shown", "yes"], ["class", a.id]]);
  assert.equal(blank.status, 400);
  assert.deepEqual(await teaches(t.teacher.personId), ["E2"], "nothing saved");
  // The audit log says the name changed, not what it is.
  const logs = (await pool.query(`select after from audit_log where action = 'staff.update' and target_id = $1`, [t.teacher.personId])).rows;
  assert.equal(logs.length, 2);
  assert.ok(!JSON.stringify(logs).includes("Tomas"));
});

test("archiving a teacher: asks first, ends every staff role and class, withdraws invitations, tells the apps, and the leavers job deletes them after 90 days", async () => {
  const t = await school(), me = await session(t.admin);
  const a = await t.cls("R1");
  await pool.query(`insert into membership (person_id, school_id, role, status, started_at) values ($1,$2,'year_leader','active',now())`, [t.teacher.personId, t.school.id]);
  await pool.query(`insert into staff_year (school_id, person_id, year_group) values ($1,$2,7)`, [t.school.id, t.teacher.personId]);
  await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,'teacher','active')`, [a.id, t.teacher.personId]);
  await tx((db) => inv.createInvitation(db, { schoolId: t.school.id, email: t.teacher.account.email, role: "librarian" }));
  const path = `/school/${t.school.id}/staff/${t.teacher.personId}`;
  assert.match(await (await post(`${path}/archive`, me)).text(), /Archive Tom E\.\?[\s\S]*R1/);
  assert.deepEqual(await roleNow(t.teacher.personId, t.school.id), ["teacher", "year_leader"]);
  assert.equal((await post(`${path}/archive`, me, [["confirm", "yes"]])).status, 303);
  assert.deepEqual(await roleNow(t.teacher.personId, t.school.id), []);
  assert.deepEqual(await teaches(t.teacher.personId), []);
  assert.deepEqual(await capsFor(pool, t.teacher.personId), []);
  assert.equal(await openInvite(t.teacher.account.email), undefined);
  assert.equal((await one(`select count(*)::int as n from staff_year where person_id = $1`, [t.teacher.personId])).n, 0);
  assert.deepEqual((await pool.query(`select change, reason from account_change where person_id = $1`, [t.teacher.personId])).rows, Array(2).fill({ change: "archived", reason: "left_school" }));
  assert.match(await html(`/school/${t.school.id}?section=staff`, me), /<h2>Archived<\/h2>[\s\S]*Tom E\./);
  const day = 86400_000, due = async (days) => (await planJobs(pool, new Date(Date.now() + days * day)))._leavers.includes(t.teacher.personId);
  assert.equal(await due(89), false);
  assert.equal(await due(91), true);

  // Restoring gives back the roles, no classes and no years.
  assert.equal((await post(`${path}/restore`, me)).status, 303);
  assert.deepEqual(await roleNow(t.teacher.personId, t.school.id), ["teacher", "year_leader"]);
  assert.deepEqual(await teaches(t.teacher.personId), []);
  assert.equal((await one(`select count(*)::int as n from account_change where person_id = $1 and change = 'restored'`, [t.teacher.personId])).n, 2);
  assert.equal(await due(91), false);
  assert.equal((await post(`${path}/restore`, me)).status, 404, "only once");
});

test("someone archived can be invited back, and the apps hear that they are back", async () => {
  const t = await school(), a = await t.cls("BK1");
  await tx((db) => sp.archiveStaff(db, { schoolId: t.school.id, personId: t.teacher.personId, actor: t.actor }));
  const made = await tx((db) => inv.createInvitation(db, { schoolId: t.school.id, email: t.teacher.account.email, classIds: [a.id] }));
  const back = await accept(made.invitation.id, t.teacher.account);
  assert.equal(back.person_id, t.teacher.personId);
  assert.deepEqual(await teaches(t.teacher.personId), ["BK1"]);
  assert.equal((await sp.archivedStaff(pool, t.school.id)).length, 0);
  assert.deepEqual((await pool.query(`select change from account_change where person_id = $1 order by id`, [t.teacher.personId])).rows.map((r) => r.change), ["archived", "restored"]);
});

test("nobody archives themselves, the only school admin, or someone who runs the group; a role the school stopped using doesn't come back", async () => {
  const t = await school(), me = await session(t.admin);
  const archive = (id, actor = t.actor) => tx((db) => sp.archiveStaff(db, { schoolId: t.school.id, personId: id, actor }));
  assert.equal((await post(`/school/${t.school.id}/staff/${t.admin.personId}/archive`, me, [["confirm", "yes"]])).status, 409);
  await assert.rejects(archive(t.admin.personId, { ...t.actor, personId: randomUUID() }), /only school admin/);
  const second = await t.mk("school_admin", "Sam");
  await pool.query(`insert into group_role (person_id, role) values ($1,'admin')`, [second.personId]);
  await assert.rejects(archive(second.personId), /whole school group/);
  await pool.query(`delete from group_role where person_id = $1`, [second.personId]);
  // Two admins archiving each other at once: one wins, and an admin is left.
  const both = await Promise.allSettled([archive(second.personId), archive(t.admin.personId, { ...t.actor, personId: second.personId })]);
  assert.equal(both.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal((await one(`select count(*)::int as n from membership where school_id = $1 and role = 'school_admin' and status = 'active'`, [t.school.id])).n, 1);
  const tech = await t.mk("technician", "Tia");
  await archive(tech.personId, { ...t.actor, personId: randomUUID() });
  await tx((db) => archiveSchoolRole(db, { schoolId: t.school.id, role: "technician" }));
  await assert.rejects(tx((db) => sp.restoreStaff(db, { schoolId: t.school.id, personId: tech.personId, actor: t.actor })), { code: "role_not_used" });
});

test("an admin makes a class with its teachers, changes it, clears a box, archives it and restores it", async () => {
  const t = await school(), me = await session(t.admin), other = await t.mk("teacher", "Una");
  const list = `/school/${t.school.id}/class-list`;
  const form = await html(`${list}/new`, me);
  assert.match(form, /data-filter-rows="pick-teachers"/);
  assert.doesNotMatch(form, /<select/);
  const made = await post(`${list}/new`, me, [["name", "Year 6 Maths"], ["code", "26-6H"], ["subject", "Maths"], ["year_group", "6"], ["academic_year", "2026"], ["join_policy", "approval"], ["teacher", t.teacher.personId]]);
  assert.equal(made.status, 303);
  const c = await one(`select * from class where school_id = $1`, [t.school.id]);
  assert.equal(made.headers.get("location"), `${list}/${c.id}?done=class_made`);
  assert.match(c.join_code, /^[A-Z2-9]{6}$/);
  assert.deepEqual([c.name, c.code, c.year_group, c.academic_year, c.created_by], ["Year 6 Maths", "26-6H", 6, 2026, t.admin.personId]);
  assert.deepEqual(await teaches(t.teacher.personId), ["26-6H"]);
  assert.deepEqual(await teaches(t.admin.personId), [], "the admin who makes it doesn't teach it");
  const page = await html(`${list}/${c.id}`, me);
  assert.ok(page.includes(`/join/${c.join_code}`));

  const taken = await post(`${list}/new`, me, [["name", "Copy"], ["code", "26-6H"]]);
  assert.equal(taken.status, 409);
  assert.match(await taken.text(), /already exists[\s\S]*value="Copy"/);
  assert.equal((await post(`${list}/new`, me, [["name", "Bad year"], ["year_group", "99"]])).status, 400);

  assert.equal((await post(`${list}/${c.id}`, me, [["name", "Year 6 Maths set 1"], ["code", "26-6H"], ["subject", ""], ["year_group", "6"], ["join_policy", "closed"], ["teacher", other.personId]])).status, 303);
  const now = await one(`select * from class where id = $1`, [c.id]);
  assert.deepEqual([now.name, now.subject, now.academic_year, now.join_policy], ["Year 6 Maths set 1", null, null, "closed"]);
  assert.deepEqual(await teaches(t.teacher.personId), []);
  assert.deepEqual(await teaches(other.personId), ["26-6H"]);
  assert.ok(!(await html(`${list}/${c.id}`, me)).includes(`/join/${c.join_code}`), "a closed class shows no link");

  assert.match(await (await post(`${list}/${c.id}/archive`, me)).text(), /Archive 26-6H/);
  assert.equal((await post(`${list}/${c.id}/archive`, me, [["confirm", "yes"]])).status, 303);
  assert.ok((await one(`select archived_at from class where id = $1`, [c.id])).archived_at);
  assert.deepEqual((await capsFor(pool, other.personId)).find((x) => x.r === "teacher").classes, []);
  assert.equal((await post(`${list}/${c.id}`, me, [["name", "Too late"]])).status, 409);
  assert.equal((await post(`${list}/${c.id}/restore`, me)).status, 303);
  assert.deepEqual((await capsFor(pool, other.personId)).find((x) => x.r === "teacher").classes, [c.id]);
  assert.equal((await one(`select archived_at from class where id = $1`, [c.id])).archived_at, null);
  assert.deepEqual((await pool.query(`select action from audit_log where target_id = $1 order by id`, [c.id])).rows.map((r) => r.action), ["class.create", "class.update", "class.archive", "class.restore"]);
});

test("a class the school archived stays archived when the whole school is archived and brought back", async () => {
  const t = await school(), a = await t.cls("W1"), b = await t.cls("W2");
  await tx((db) => sp.setClassArchived(db, { schoolId: t.school.id, classId: a.id, archived: true, actor: t.actor }));
  await tx((db) => archiveSchool(db, { schoolId: t.school.id }));
  await tx((db) => unarchiveSchool(db, { schoolId: t.school.id }));
  const st = async (id) => (await one(`select status from class where id = $1`, [id])).status;
  assert.deepEqual([await st(a.id), await st(b.id)], ["archived", "active"]);
});

test("a school whose agreement has ended is read-only: no invitations or class changes, but a leaver can still be archived", async () => {
  const t = await school(), me = await session(t.admin), c = await t.cls("RO1");
  await pool.query(`update school_agreement set ended_at = now() where group_id = $1`, [t.groupId]);
  assert.equal((await post(`/school/${t.school.id}/staff/invite`, me, [["email", "x@example.test"]])).status, 403);
  assert.equal((await post(`/school/${t.school.id}/class-list/new`, me, [["name", "N"]])).status, 403);
  assert.equal((await post(`/school/${t.school.id}/class-list/${c.id}`, me, [["name", "N"]])).status, 403);
  assert.equal((await post(`/school/${t.school.id}/staff/${t.teacher.personId}/archive`, me, [["confirm", "yes"]])).status, 303);
});

test("names and class names are shown as text, never as HTML", async () => {
  const t = await school(), me = await session(t.admin);
  await pool.query(`update person set given_name = '<img src=x>' where id = $1`, [t.teacher.personId]);
  await one(`insert into class (school_id, group_id, name) values ($1,$2,'<script>alert(1)</script>') returning id`, [t.school.id, t.groupId]);
  for (const p of ["?section=staff", "?section=class-list", "/staff/invite", "/class-list/new", `/staff/${t.teacher.personId}`]) {
    const body = await html(`/school/${t.school.id}${p}`, me);
    assert.doesNotMatch(body, /<img src=x>|<script>alert/, p);
  }
});
