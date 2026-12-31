// Central sign-up, app access and teacher-made classes, against a throwaway *_test database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { schoolFlowsOn } from "./flows.mjs";
import { randomUUID } from "node:crypto";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const su = await import("../src/signup.js");
const cl = await import("../src/classes.js");
const { capsFor } = await import("../src/caps.js");

let n = 0;
const user = (extra = {}) => ({ sub: randomUUID(), email: `su${++n}-${Date.now()}@example.test`, email_verified: true, given_name: "Sam", family_name: "Lee", ...extra });
const session = (kind, extra = {}) => ({ kind, app_code: "material-shop", country_code: "SA", ...extra });

before(async () => { await migrate({ log: () => {} }); await schoolFlowsOn(pool); });
after(async () => { await pool.end(); });

test("return_to must sit under one of the app's URLs", () => {
  const app = { return_urls: ["https://materials.mr-salih.org/"] };
  assert.equal(su.safeReturnTo(app, "https://materials.mr-salih.org/welcome?x=1"), "https://materials.mr-salih.org/welcome?x=1");
  assert.equal(su.safeReturnTo(app, "https://materials.mr-salih.org.evil.test/"), null);
  assert.equal(su.safeReturnTo(app, "javascript:alert(1)"), null);
  assert.equal(su.safeReturnTo(app, "https://other.test/"), null);
  assert.equal(su.safeReturnTo(null, "https://materials.mr-salih.org/"), null);
});

// --- schools only (Leroy, Dec 5, 2026) --------------------------------------------

const inv = await import("../src/invitations.js");
const { asAdmin } = await import("./asadmin.js");

async function schoolWithAdmin({ verified = true } = {}) {
  const g = (await pool.query(`insert into "group" (kind, name, country_code) values ('school', $1, 'SA') returning id`, [`Inv school ${++n}`])).rows[0].id;
  const s = (await pool.query(`insert into school (group_id, name, short_code, country_code, verification) values ($1,$2,$3,'SA',$4) returning *`,
    [g, `Inv School ${n}`, `inv-${n}-${Date.now()}`, verified ? "verified" : "unverified"])).rows[0];
  await pool.query(`insert into subscription (group_id, plan_code, status, source) values ($1,'free','active','default')`, [g]);
  await pool.query(`insert into school_app (school_id, app_code) values ($1,'dino'),($1,'material-shop')`, [s.id]);
  const acc = (await pool.query(`insert into account (keycloak_sub, email) values ($1,$2) returning id`, [randomUUID(), `adm${n}-${Date.now()}@example.test`])).rows[0].id;
  const pe = (await pool.query(`insert into person (account_id, group_id, given_name) values ($1,$2,'Adm') returning id`, [acc, g])).rows[0].id;
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'school_admin','active')`, [pe, s.id]);
  // Pupils only under a signed school data agreement (Dec 5, 2026).
  await pool.query(`insert into school_agreement (group_id, version, method, signer_name, signer_role) values ($1,'test','recorded','Adm','Principal')`, [g]);
  return { school: s, ctx: { sub: pe, acct: acc, grp: g, aud: "dino", caps: await capsFor(pool, pe) } };
}

/** A teacher who joined a verified school from its invitation; returns a context like a token's. */
async function invitedTeacher(extra = {}) {
  const { school } = await schoolWithAdmin();
  const u = user();
  const made = await tx((db) => inv.createInvitation(db, { schoolId: school.id, email: u.email }));
  const r = await tx((db) => su.completeSignup(db, { session: session("teacher", { invitation_id: made.invitation.id, ...extra }), user: u }));
  return { r, u, school, made };
}
async function teacherCtx() {
  const { r } = await invitedTeacher();
  const pe = r.joined.person_id;
  return { sub: pe, acct: r.account_id, grp: r.group_id, aud: "material-shop", caps: await capsFor(pool, pe) };
}

test("no public teacher sign-up: without a school invitation no account is made", async () => {
  const u = user();
  await assert.rejects(tx((db) => su.completeSignup(db, { session: session("teacher"), user: u })), { code: "invitation_required" });
  assert.equal((await pool.query(`select 1 from account where keycloak_sub = $1`, [u.sub])).rowCount, 0);
});

test("signing in with a login that has no UMS account says it isn't part of a school", async () => {
  const r = await tx((db) => su.completeSignup(db, { session: session("existing"), user: user() }));
  assert.equal(r.status, "not_in_school");
});

test("a new teacher signs up from an invitation: teacher at the school, app access, no solo group", async () => {
  const { r, school, made } = await invitedTeacher();
  assert.equal(r.status, "done");
  assert.equal(r.group_id, school.group_id);
  assert.equal(r.app_access, "active");
  const kinds = (await pool.query(`select g.kind from person p join "group" g on g.id = p.group_id where p.account_id = $1`, [r.account_id])).rows.map((x) => x.kind);
  assert.deepEqual(kinds, ["school"]);
  const caps = await capsFor(pool, r.joined.person_id);
  assert.ok(caps.some((c) => c.r === "teacher" && c.school === school.id));
  assert.ok(!caps.some((c) => c.r === "group_owner"));
  assert.equal((await inv.findInvitation(pool, made.token)).error, "accepted");
});

test("signing in to another app just adds the app", async () => {
  const { r, u } = await invitedTeacher();
  const again = await tx((db) => su.completeSignup(db, { session: session("existing", { app_code: "dino" }), user: u }));
  assert.equal(again.existing, true);
  assert.equal(again.account_id, r.account_id);
  const apps = (await pool.query(`select app_code, source from app_access where account_id = $1 order by app_code`, [r.account_id])).rows;
  assert.deepEqual(apps, [{ app_code: "dino", source: "first_sign_in" }, { app_code: "material-shop", source: "signup" }]);
});

test("an email that already has an account is refused", async () => {
  const { u, school } = await invitedTeacher();
  const { school: other } = await schoolWithAdmin();
  const made = await tx((db) => inv.createInvitation(db, { schoolId: other.id, email: u.email }));
  await assert.rejects(tx((db) => su.completeSignup(db, { session: session("teacher", { invitation_id: made.invitation.id }), user: { ...u, sub: randomUUID() } })),
    { code: "email_in_use" });
  assert.ok(school);
});

test("unverified email is refused", async () => {
  const { school } = await schoolWithAdmin();
  const u = user({ email_verified: false });
  const made = await tx((db) => inv.createInvitation(db, { schoolId: school.id, email: u.email }));
  await assert.rejects(tx((db) => su.completeSignup(db, { session: session("teacher", { invitation_id: made.invitation.id }), user: u })),
    { code: "email_not_verified" });
});

test("an app that needs approval starts pending", async () => {
  await pool.query(`insert into app (code, name, keycloak_client_id, access_policy, approved, school_flow) values ('gated-test', 'Gated', 'gated-test', 'approval', true, true) on conflict do nothing`);
  const { r } = await invitedTeacher({ app_code: "gated-test" });
  assert.equal(r.app_access, "pending");
});

test("an app that holds no personal data can't send people to sign up", async () => {
  await pool.query(`insert into app (code, name, keycloak_client_id, data_mode) values ('guest-test', 'Guest game', 'guest-test', 'no_personal_data') on conflict do nothing`);
  assert.equal(await su.findApp(pool, "guest-test"), null);
  assert.equal((await su.findApp(pool, "material-shop")).code, "material-shop");
});

test("staff can only be invited to a verified school, and a link stops working if the school loses it", async () => {
  const { school } = await schoolWithAdmin({ verified: false });
  await assert.rejects(tx((db) => inv.createInvitation(db, { schoolId: school.id, email: user().email })), { code: "school_not_verified" });
  const { school: ok } = await schoolWithAdmin();
  const u = user();
  const made = await tx((db) => inv.createInvitation(db, { schoolId: ok.id, email: u.email }));
  await pool.query(`update school set verification = 'unverified' where id = $1`, [ok.id]);
  assert.equal((await inv.findInvitation(pool, made.token)).error, "not_found");
  await assert.rejects(tx((db) => su.completeSignup(db, { session: session("teacher", { invitation_id: made.invitation.id }), user: u })),
    { code: "invitation_gone" });
});

test("a school admin makes a class in their school, with a join code; a teacher can't (Leroy, Dec 16)", async () => {
  const ctx = await teacherCtx();
  await assert.rejects(tx((db) => cl.createClass(db, { ctx, name: "Year 8 DT" })), { status: 403, code: "school_admins_only" });
  const c = await tx((db) => cl.createClass(db, { ctx: asAdmin(ctx), name: "Year 8 DT", joinPolicy: "open" }));
  assert.match(c.join_code, /^[A-Z2-9]{6}$/);
  assert.equal(c.group_id, ctx.grp);
  const caps = await capsFor(pool, ctx.sub);
  assert.ok(caps.find((x) => x.r === "teacher").classes.includes(c.id));
  // Someone else's token cannot make classes in this group.
  const other = await teacherCtx();
  await assert.rejects(tx((db) => cl.createClass(db, { ctx: { ...other, grp: ctx.grp }, name: "x" })), { status: 404 });
});

test("no classes, and no joining, in an unverified school", async () => {
  const { school, ctx } = await schoolWithAdmin({ verified: false });
  await assert.rejects(tx((db) => cl.createClass(db, { ctx, schoolId: school.id, name: "Nope" })), { code: "school_not_verified" });
  await pool.query(`insert into class (school_id, group_id, name, join_code) values ($1,$2,'Old class','UNVER7')`, [school.id, school.group_id]);
  assert.equal(await su.classForCode(pool, "UNVER7"), null);
  await assert.rejects(su.createJoiningPupil({ code: "UNVER7", login: `u${++n}`, password: "pupil-pass-1", given: "A", family: "B", kc: fakeKeycloak() }),
    { code: "no_such_class" });
  const acc = (await pool.query(`insert into account (keycloak_sub, username) values ($1,$2) returning *`, [randomUUID(), `uv${n}`])).rows[0];
  await assert.rejects(tx((db) => cl.joinClass(db, { account: acc, joinCode: "UNVER7", via: "dino" })), { code: "no_such_class" });
});

test("a leftover solo teacher can't make classes, and their old class links don't work", async () => {
  const { legacySoloTeacher } = await import("./legacy.js");
  const t = await tx((db) => legacySoloTeacher(db));
  const ctx = { sub: t.personId, acct: t.account_id, grp: t.group_id, aud: "dino", caps: await capsFor(pool, t.personId) };
  await assert.rejects(tx((db) => cl.createClass(db, { ctx, name: "Solo class" })), (e) => [400, 403, 404].includes(e.status));
  await pool.query(`insert into class (school_id, group_id, name, join_code) values ($1,$2,'Solo class','SOLO77')`, [t.school_id, t.group_id]);
  assert.equal(await su.classForCode(pool, "SOLO77"), null);
});

test("a signed-in pupil joins a second class by code: waits, then the teacher says yes", async () => {
  const t1 = await teacherCtx();
  const first = await tx((db) => cl.createClass(db, { ctx: asAdmin(t1), name: "First class" }));
  const p = await su.createJoiningPupil({ code: first.join_code, login: `kid${++n}`, password: "pupil-pass-1", given: "Kid", family: "K", kc: fakeKeycloak() });
  const account = (await pool.query(`select * from account where id = $1`, [p.account_id])).rows[0];
  const t2 = t1; // the same school: another school group needs a separate account (Leroy, Dec 30 2026)
  const c = await tx((db) => cl.createClass(db, { ctx: asAdmin(t2), name: "Second class", joinPolicy: "open" }));
  const j = await tx((db) => cl.joinClass(db, { account, joinCode: c.join_code, via: "material-shop" }));
  assert.equal(j.status, "pending");                // even an 'open' class waits (Leroy, Dec 4)
  assert.deepEqual(await capsFor(pool, j.person_id), []);
  const tctx = { ...t2, caps: await capsFor(pool, t2.sub) };
  await tx((db) => cl.decideJoin(db, { ctx: tctx, classId: c.id, personId: j.person_id, approve: true }));
  assert.ok((await capsFor(pool, j.person_id)).find((x) => x.r === "pupil").classes.includes(c.id));
  await assert.rejects(tx((db) => cl.joinClass(db, { account, joinCode: "NOPE99", via: "material-shop" })), { code: "no_such_class" });
  // "Sign in and join" from a join page does the same through sign-up's callback.
  const t3 = t1;
  const third = await tx((db) => cl.createClass(db, { ctx: asAdmin(t3), name: "Third class" }));
  const r = await tx((db) => su.completeSignup(db, { session: session("existing", { join_code: third.join_code }), user: { sub: account.keycloak_sub } }));
  assert.equal(r.classJoin.status, "pending");
  assert.equal(r.classJoin.group_id, t3.grp);
});

test("only a school admin (or group owner/admin) of that school may invite", async () => {
  const { school, ctx } = await schoolWithAdmin();
  assert.match(inv.inviteCapacity(ctx, school), /^school_admin:school:/);
  const t = await teacherCtx();
  assert.equal(inv.inviteCapacity(t, school), null);
  assert.equal(inv.inviteCapacity({ ...ctx, grp: randomUUID() }, school), null);
});

test("a teacher at one school accepts another school's invitation and keeps both", async () => {
  const { r: first, u } = await invitedTeacher();
  const { school } = await schoolWithAdmin();
  const made = await tx((db) => inv.createInvitation(db, { schoolId: school.id, email: u.email }));
  const r = await tx((db) => su.completeSignup(db, { session: session("existing", { invitation_id: made.invitation.id }), user: u }));
  assert.equal(r.account_id, first.account_id);
  assert.equal(r.joined.group_id, school.group_id);
  const n2 = (await pool.query(`select count(*)::int n from person where account_id = $1`, [first.account_id])).rows[0].n;
  assert.equal(n2, 2);
});

test("an invitation only works for its own email, once, and a newer one replaces it", async () => {
  const { school } = await schoolWithAdmin();
  const u = user();
  const old = await tx((db) => inv.createInvitation(db, { schoolId: school.id, email: u.email.toUpperCase() }));
  const made = await tx((db) => inv.createInvitation(db, { schoolId: school.id, email: u.email }));
  assert.equal((await inv.findInvitation(pool, old.token)).error, "revoked");
  await assert.rejects(tx((db) => su.completeSignup(db, { session: session("teacher", { invitation_id: made.invitation.id }), user: user() })),
    { code: "invitation_email_mismatch" });
  await tx((db) => su.completeSignup(db, { session: session("teacher", { invitation_id: made.invitation.id }), user: u }));
  await assert.rejects(tx((db) => inv.createInvitation(db, { schoolId: school.id, email: u.email })), { code: "already_member" });
  await assert.rejects(tx((db) => inv.createInvitation(db, { schoolId: school.id, email: "not-an-email" })), { code: "bad_email" });
  assert.equal(inv.maskEmail("jane.doe@bisak.org"), "j***@bisak.org");
});

// --- pupils join by class link or code, making their own account (Leroy, Dec 4) ---

function fakeKeycloak() {
  const users = new Map();
  return {
    users,
    findUserByUsername: async (u) => [...users.values()].find((x) => x.username === u) ?? null,
    findUserByEmail: async (e) => [...users.values()].find((x) => x.email === e) ?? null,
    createUser: async (u) => { const id = randomUUID(); users.set(id, { id, ...u }); return id; },
    deleteUser: async (id) => { users.delete(id); },
  };
}

test("pupil form checks: names, username or email, password", () => {
  const ok = { login: "sara_k", password: "long-enough", password2: "long-enough", given: "Sara", family: "K" };
  assert.equal(su.checkPupilForm(ok), null);
  assert.match(su.checkPupilForm({ ...ok, login: "sa" }), /3 to 30/);
  assert.match(su.checkPupilForm({ ...ok, login: "school.ab12" }), /3 to 30/);
  assert.match(su.checkPupilForm({ ...ok, login: "x@y" }), /email/);
  assert.match(su.checkPupilForm({ ...ok, login: "sara@example.test" }), /not an email/);
  assert.equal(su.checkPupilForm({ ...ok, login: "sara@example.test", allowEmail: true }), null, "staff made by a site admin");
  assert.match(su.checkPupilForm({ ...ok, password2: "different!" }), /different/);
  assert.match(su.checkPupilForm({ ...ok, password: "short", password2: "short" }), /8 characters/);
  assert.match(su.checkPupilForm({ ...ok, password: "sara_k", password2: "sara_k" }), /8 characters|username/);
  assert.match(su.checkPupilForm({ ...ok, given: " " }), /first name/);
});

test("a pupil makes an account from the class link, waits for the teacher, then is in the class; no email check", async () => {
  const ctx = await teacherCtx();
  const c = await tx((db) => cl.createClass(db, { ctx: asAdmin(ctx), name: "Link class", joinPolicy: "open" }));
  const kc = fakeKeycloak();
  const login = `pupil${++n}`;
  const r = await su.createJoiningPupil({ code: c.join_code, login, password: "pupil-pass-1", given: "Pat", family: "P", appCode: "dino", kc });
  assert.equal(r.status, "pending");               // waits for the teacher (Leroy, Dec 4)
  const tctx = { ...ctx, caps: await capsFor(pool, ctx.sub) };
  await tx((db) => cl.decideJoin(db, { ctx: tctx, classId: c.id, personId: r.person_id, approve: true }));
  assert.equal(r.group_id, ctx.grp);
  const kcUser = [...kc.users.values()][0];
  assert.equal(kcUser.username, login);
  assert.equal(kcUser.email, undefined);       // no email on the Keycloak user, so nothing to verify
  const acc = (await pool.query(`select username, email from account where id = $1`, [r.account_id])).rows[0];
  assert.deepEqual(acc, { username: login, email: null });
  assert.ok((await capsFor(pool, r.person_id)).find((x) => x.r === "pupil").classes.includes(c.id));
  // The same username again, from anyone, is refused, and Keycloak is left as it was.
  await assert.rejects(su.createJoiningPupil({ code: c.join_code, login, password: "pupil-pass-2", given: "Other", family: "P", kc }), { code: "login_taken" });
  assert.equal(kc.users.size, 1);
});

test("an email address can't be a pupil login", async () => {
  const ctx = await teacherCtx();
  const c = await tx((db) => cl.createClass(db, { ctx: asAdmin(ctx), name: "Email class", joinPolicy: "open" }));
  const teacherEmail = (await pool.query(`select email from account where id = $1`, [ctx.acct])).rows[0].email;
  await assert.rejects(su.createJoiningPupil({ code: c.join_code, login: teacherEmail, password: "pupil-pass-1", kc: fakeKeycloak() }), { code: "email_not_offered" });
});

test("a failed join removes the Keycloak user it made", async () => {
  const kc = fakeKeycloak();
  await assert.rejects(su.createJoiningPupil({ code: "NOPE22", login: `p${++n}`, password: "pupil-pass-1", given: "A", family: "B", kc }), { code: "no_such_class" });
  assert.equal(kc.users.size, 0);
});
