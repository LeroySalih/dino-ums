// Every way in is off until a site admin switches it on (Leroy, Dec 27 2026;
// docs/design/13-installations.md). Off stops new people; those who already
// have an account keep it. Against a throwaway *_test database.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const inst = await import("../src/installation.js");
const { wizard } = await import("../src/wizard.js");
const { signup, completeSignup, createJoiningPupil } = await import("../src/signup.js");
const { joinClass, settleJoin } = await import("../src/classes.js");
const { createInvitation, acceptInvitation } = await import("../src/invitations.js");
const { requireAddPupils } = await import("../src/access.js");
const { adminOp } = await import("../src/admin.js");
const { contextFor } = await import("../src/context.js");
const { currentVersions, legalRoutes } = await import("../src/legal.js");
const { createSelfSignedUpPupil } = await import("../src/selfsignup.js");
const { PERMISSION, createHomeChild } = await import("../src/homeaccounts.js");

const OFF = inst.readInstallation({});
const on = (...keys) => inst._setInstallation({ ...OFF, ...Object.fromEntries(keys.map((k) => [k, true])) });
const FLOW_KEYS = ["guest", "selfSignup", "parentHomeAccounts", "teacher", "school"];
const kc = { createUser: async () => randomUUID(), deleteUser: async () => {}, withoutAccountPages: async () => {}, findUserByUsername: async () => null, findUserByEmail: async () => null };
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
let base, server, n = 0;
const uniq = () => `off${Date.now().toString(36)}${++n}`;
const get = async (path) => { const r = await fetch(base + path, { redirect: "manual" }); return { status: r.status, location: r.headers.get("location"), html: await r.text() }; };
const post = async (path, form) => { const r = await fetch(base + path, { method: "POST", redirect: "manual", body: new URLSearchParams(form) }); return { status: r.status, location: r.headers.get("location"), html: await r.text() }; };

before(async () => {
  await migrate({ log: () => {} });
  const app = express();
  app.use("/signup", wizard);
  app.use("/signup", signup);
  app.use(legalRoutes);
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await pool.end(); });
beforeEach(() => { on(); });

/** A verified school with a class, an app switched on, a pupil already in the class and one waiting. */
async function school() {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'SA') returning id`, [uniq()])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification, verified_at) values ($1,$2,$3,'SA','verified',now()) returning *`, [g, uniq(), uniq()]);
  await pool.query(`insert into school_agreement (group_id, version, method, signer_name, signer_role) values ($1,'test','recorded','Adm','Principal')`, [g]);
  const code = uniq();
  await pool.query(`insert into app (code, name, keycloak_client_id, approved, purpose, data_used) values ($1,'App',$1,true,'p','d')`, [code]);
  await pool.query(`insert into school_app (school_id, app_code, enabled) values ($1,$2,true)`, [s.id, code]);
  const cls = await one(`insert into class (school_id, group_id, name, code, join_code) values ($1,$2,$3,$3,$4) returning *`, [s.id, g, uniq(), randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()]);
  const member = async (status) => {
    const acc = await one(`insert into account (keycloak_sub, username) values ($1,$2) returning *`, [randomUUID(), uniq()]);
    const pe = (await one(`insert into person (account_id, group_id) values ($1,$2) returning id`, [acc.id, g])).id;
    await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'pupil',$3)`, [pe, s.id, status]);
    await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,'pupil',$3)`, [cls.id, pe, status]);
    return { account: acc, personId: pe };
  };
  return { s, g, cls, code, pupil: await member("active"), waiting: await member("pending") };
}
const account = (email = `${uniq()}@example.test`) => one(`insert into account (keycloak_sub, email) values ($1,$2) returning *`, [randomUUID(), email]);

test("all five are off in code, in every country, and the environment has no say", () => {
  for (const UMS_INSTALLATION of ["sa", "uk"]) {
    const s = inst.readInstallation({ UMS_INSTALLATION, UMS_GUEST: "on", UMS_TEACHER: "on", UMS_SCHOOL: "on", UMS_SELF_SIGNUP: "on" });
    assert.deepEqual(FLOW_KEYS.map((k) => s[k]), [false, false, false, false, false]);
    assert.equal(s.teacherNoSchool, false);
  }
});

test("a page saved before Guest, Teacher and School had a switch leaves those three off", async () => {
  await pool.query(`delete from installation_settings`);
  try {
    await pool.query(`insert into installation_settings (self_signup, self_signup_min_age, parent_home_accounts, school_pick_list) values (true, 13, true, false)`);
    const s = await inst.loadInstallation(pool);
    assert.deepEqual(FLOW_KEYS.map((k) => s[k]), [false, true, true, false, false]);
  } finally { await pool.query(`delete from installation_settings`); }
});

test("Teacher off: the class link, the code page, joining and pupil cards are refused; nothing is made", async () => {
  const { cls } = await school();
  for (const path of ["/signup/join", `/signup/join/${cls.join_code}`]) {
    const r = await get(path);
    assert.equal(r.status, 403, path);
    assert.match(r.html, /Class links are switched off/);
  }
  assert.equal((await post(`/signup/join/${cls.join_code}`, { login: uniq(), password: "long-enough", password2: "long-enough" })).status, 403);
  assert.equal((await get(`/signup/existing?join=${cls.join_code}`)).location, "/signup/join");
  const refused = { status: 403, code: "teacher_flow_off" };
  await assert.rejects(tx(async (db) => joinClass(db, { account: await account(), joinCode: cls.join_code, via: "ums" })), refused);
  await assert.rejects(createJoiningPupil({ code: cls.join_code, login: uniq(), password: "long-enough", kc }), refused);
  await assert.rejects(requireAddPupils(pool, { ctx: {}, cls, capacity: "teacher:class:x" }), refused);
  assert.equal((await one(`select count(*)::int as n from class_member where class_id = $1`, [cls.id])).n, 2);

  on("teacher");
  assert.equal((await get(`/signup/join/${cls.join_code}`)).status, 200);
  assert.equal((await createJoiningPupil({ code: cls.join_code, login: uniq(), password: "long-enough", kc })).status, "pending");
});

test("School off: no new schools, no invitations sent or taken up, no users made by the site admin", async () => {
  const { s } = await school();
  on("school");
  const email = `${uniq()}@example.test`;
  const made = await tx((db) => createInvitation(db, { schoolId: s.id, email }));
  assert.equal((await get(`/signup/invite/${made.token}`)).status, 200);
  assert.equal((await get("/signup/school")).status, 200);

  on("teacher");
  for (const [path, title] of [[`/signup/invite/${made.token}`, /Invitations are switched off/], ["/signup/school", /School sign-up is switched off/]]) {
    const r = await get(path);
    assert.equal(r.status, 403, path);
    assert.match(r.html, title);
  }
  assert.equal((await post("/signup/school", { school_name: "Made-up School" })).status, 403);
  assert.equal((await post("/signup", { invite: made.token, kind: "teacher" })).location, `/signup/invite/${made.token}`, "not on to Keycloak");
  const refused = { status: 403, code: "school_flow_off" };
  await assert.rejects(tx((db) => createInvitation(db, { schoolId: s.id, email: `${uniq()}@example.test` })), refused);
  const invited = await account(email);
  await assert.rejects(tx((db) => acceptInvitation(db, { invitationId: made.invitation.id, account: invited, via: "ums" })), refused);
  // Switched off while they were at Keycloak: no account is left behind.
  const user = { sub: randomUUID(), email: `${uniq()}@example.test`, email_verified: true, given_name: "Dana", family_name: "Head" };
  await assert.rejects(tx((db) => completeSignup(db, { session: { kind: "school", school_form: {} }, user })), refused);
  assert.equal(await one(`select 1 from account where keycloak_sub = $1`, [user.sub]), undefined);
  const admin = await one(`insert into account (keycloak_sub, email, is_platform_admin) values ($1,$2,true) returning id`, [randomUUID(), `${uniq()}@example.test`]);
  await assert.rejects(adminOp("admin.person.create", { accountId: admin.id, body: { school_id: s.id, role: "teacher", given_name: "A", family_name: "B", login: uniq(), password: "long-enough" } }), refused);

  on("school");
  assert.equal((await tx((db) => acceptInvitation(db, { invitationId: made.invitation.id, account: invited, via: "ums" }))).school_id, s.id, "the same link works again");
});

test("a new parent account needs School, Teacher or Pupil + Parent", async () => {
  const user = () => ({ sub: randomUUID(), email: `${uniq()}@example.test`, email_verified: true });
  const done = (u) => tx((db) => completeSignup(db, { session: { kind: "parent", legal_versions: currentVersions() }, user: u }));
  assert.equal((await get("/signup/parent")).status, 403);
  assert.equal((await post("/signup", { kind: "parent" })).location, "/signup/parent");
  await assert.rejects(done(user()), { code: "school_flow_off" });
  for (const flow of ["school", "teacher", "parentHomeAccounts"]) {
    on(flow);
    assert.equal((await get("/signup/parent")).status, 200, flow);
    assert.equal((await done(user())).parent, true, flow);
  }
});

test("the sign-up and home pages offer only what is on", async () => {
  let start = (await get("/signup")).html, home = (await get("/")).html;
  assert.match(start, /New accounts are switched off/);
  assert.match(start, /href="\/signup\/existing"[^>]*>Sign in</);
  assert.doesNotMatch(start, /class code|as a guest|parent account|sign up the school|Your school invites/i);
  assert.doesNotMatch(home, /as a guest|class code/);
  on("guest", "teacher");
  start = (await get("/signup")).html; home = (await get("/")).html;
  assert.match(start, /I have a class code/);
  assert.match(start, /as a guest/);
  assert.doesNotMatch(start, /sign up the school/);
  assert.match(home, /as a guest/);
});

test("apps read every way in from GET /v1/installation's view", () => {
  on("guest", "school");
  assert.deepEqual(inst.publicView(inst.installation()).flows, { guest: true, pupil: false, pupil_parent: false, teacher: false, school: true, teacher_no_school: false });
});

test("all off: people who already have an account still sign in to apps, whichever way they came", async () => {
  const { s, g, cls, code, pupil, waiting } = await school();
  await pool.query(`update app set self_signup = true where code = $1`, [code]);
  on("selfSignup", "parentHomeAccounts");
  const alone = await createSelfSignedUpPupil({ email: `${uniq()}@example.test`, login: uniq(), password: "long-enough", legalVersions: currentVersions(), kc });
  const parent = await one(`insert into account (keycloak_sub, email, email_verified_at) values ($1,$2,now()) returning *`, [randomUUID(), `${uniq()}@example.test`]);
  const child = await createHomeChild({ parent, login: uniq(), password: "child-pass-1", relationship: "mother", responsibility: PERMISSION.version, versions: currentVersions(), kc, sendMail: async () => true });
  on();
  const acc = (id) => one(`select * from account where id = $1`, [id]);
  assert.equal((await contextFor(pool, { account: pupil.account, appCode: code })).groupId, g);
  assert.equal((await contextFor(pool, { account: await acc(alone.account_id), appCode: code })).groupId, alone.group_id);
  assert.equal((await contextFor(pool, { account: await acc(child.account_id), appCode: code })).groupId, child.group_id);
  // The child can still ask for a new password, and a teacher can answer a pupil who had already asked to join.
  assert.equal((await get("/signup/child-password")).status, 200);
  assert.equal((await tx((db) => settleJoin(db, { cls: { ...cls, school_id: s.id }, personId: waiting.personId, approve: true }))).status, "active");
});
