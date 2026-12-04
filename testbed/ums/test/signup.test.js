// Central sign-up, app access and teacher-made classes, against a throwaway *_test database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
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
const monthsAgo = (years, months = 0) => {
  const d = new Date();
  return `${d.getUTCFullYear() - years}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`;
};
const session = (kind, extra = {}) => ({ kind, app_code: "material-shop", country_code: "SA", birth_year_month: null, ...extra });

before(async () => { await migrate({ log: () => {} }); });
after(async () => { await pool.end(); });

test("age counts whole years and never rounds up", () => {
  const now = new Date(Date.UTC(2026, 11, 4));
  assert.equal(su.ageFrom("2013-12-01", now), 12);   // turns 13 some time in December: not yet
  assert.equal(su.ageFrom("2013-11-01", now), 13);
  assert.equal(su.ageFrom("2014-01-01", now), 12);
});

test("Saudi age gate: 13 and over alone, under 13 refused, unknown country refused", async () => {
  const now = new Date(Date.UTC(2026, 11, 4));
  assert.equal((await su.ageGate(pool, { country: "SA", birthYearMonth: "2013-11-01", now })).outcome, "ok");
  assert.equal((await su.ageGate(pool, { country: "SA", birthYearMonth: "2014-01-01", now })).outcome, "too_young");
  assert.equal((await su.ageGate(pool, { country: "ZZ", birthYearMonth: "2000-01-01", now })).outcome, "no_rule");
  await assert.rejects(su.ageGate(pool, { country: "SA", birthYearMonth: "2030-01-01", now }), /birth month/);
});

test("return_to must sit under one of the app's URLs", () => {
  const app = { return_urls: ["https://materials.mr-salih.org/"] };
  assert.equal(su.safeReturnTo(app, "https://materials.mr-salih.org/welcome?x=1"), "https://materials.mr-salih.org/welcome?x=1");
  assert.equal(su.safeReturnTo(app, "https://materials.mr-salih.org.evil.test/"), null);
  assert.equal(su.safeReturnTo(app, "javascript:alert(1)"), null);
  assert.equal(su.safeReturnTo(app, "https://other.test/"), null);
  assert.equal(su.safeReturnTo(null, "https://materials.mr-salih.org/"), null);
});

test("teacher sign-up: account, solo group on the free plan, owner and teacher, app access", async () => {
  const u = user();
  const r = await tx((db) => su.completeSignup(db, { session: session("teacher"), user: u }));
  assert.equal(r.status, "done");
  assert.equal(r.existing, false);
  assert.equal(r.app_access, "active");
  const g = (await pool.query(`select kind, country_code from "group" where id = $1`, [r.group_id])).rows[0];
  assert.deepEqual(g, { kind: "solo_teacher", country_code: "SA" });
  const pe = (await pool.query(`select id from person where account_id = $1`, [r.account_id])).rows[0];
  const caps = await capsFor(pool, pe.id);
  assert.ok(caps.some((c) => c.r === "teacher"));
  assert.ok(caps.some((c) => c.r === "group_owner"));
  const sub = (await pool.query(`select plan_code from subscription where group_id = $1 and status = 'active'`, [r.group_id])).rows[0];
  assert.equal(sub.plan_code, "free");
});

test("same Keycloak user signing up again, or signing in to another app, just gets the app added", async () => {
  const u = user();
  const first = await tx((db) => su.completeSignup(db, { session: session("teacher"), user: u }));
  const again = await tx((db) => su.completeSignup(db, { session: session("existing", { app_code: "dino" }), user: u }));
  assert.equal(again.existing, true);
  assert.equal(again.account_id, first.account_id);
  const apps = (await pool.query(`select app_code, source from app_access where account_id = $1 order by app_code`, [first.account_id])).rows;
  assert.deepEqual(apps, [{ app_code: "dino", source: "first_sign_in" }, { app_code: "material-shop", source: "signup" }]);
  const groups = (await pool.query(`select count(*)::int n from person where account_id = $1`, [first.account_id])).rows[0].n;
  assert.equal(groups, 1);
});

test("sign in instead, with no UMS account yet, asks teacher or pupil", async () => {
  const r = await tx((db) => su.completeSignup(db, { session: session("existing"), user: user() }));
  assert.equal(r.status, "choose_kind");
});

test("an email that already has an account is refused", async () => {
  const u = user();
  await tx((db) => su.completeSignup(db, { session: session("teacher"), user: u }));
  await assert.rejects(tx((db) => su.completeSignup(db, { session: session("teacher"), user: { ...u, sub: randomUUID() } })), { code: "email_in_use" });
});

test("unverified email is refused", async () => {
  await assert.rejects(tx((db) => su.completeSignup(db, { session: session("teacher"), user: user({ email_verified: false }) })), { code: "email_not_verified" });
});

test("pupil sign-up: 13+ gets a personal group; a too-young pupil is refused and nothing is saved", async () => {
  const ok = await tx((db) => su.completeSignup(db, { session: session("pupil", { birth_year_month: monthsAgo(14) }), user: user() }));
  assert.equal((await pool.query(`select kind from "group" where id = $1`, [ok.group_id])).rows[0].kind, "personal");
  const young = user();
  await assert.rejects(tx((db) => su.completeSignup(db, { session: session("pupil", { birth_year_month: monthsAgo(10) }), user: young })), { code: "pupil_too_young" });
  assert.equal((await pool.query(`select count(*)::int n from account where keycloak_sub = $1`, [young.sub])).rows[0].n, 0);
});

test("an app that needs approval starts pending", async () => {
  await pool.query(`insert into app (code, name, keycloak_client_id, access_policy) values ('gated-test', 'Gated', 'gated-test', 'approval') on conflict do nothing`);
  const r = await tx((db) => su.completeSignup(db, { session: session("teacher", { app_code: "gated-test" }), user: user() }));
  assert.equal(r.app_access, "pending");
});

async function teacherCtx() {
  const r = await tx((db) => su.completeSignup(db, { session: session("teacher"), user: user() }));
  const pe = (await pool.query(`select id from person where account_id = $1`, [r.account_id])).rows[0].id;
  return { sub: pe, acct: r.account_id, grp: r.group_id, aud: "material-shop", caps: await capsFor(pool, pe) };
}

test("a solo teacher makes a class in their personal school, with a join code", async () => {
  const ctx = await teacherCtx();
  const c = await tx((db) => cl.createClass(db, { ctx, name: "Year 8 DT", joinPolicy: "open" }));
  assert.match(c.join_code, /^[A-Z2-9]{6}$/);
  assert.equal(c.group_id, ctx.grp);
  const caps = await capsFor(pool, ctx.sub);
  assert.ok(caps.find((x) => x.r === "teacher").classes.includes(c.id));
  // Someone else's token cannot make classes in this group.
  const other = await teacherCtx();
  await assert.rejects(tx((db) => cl.createClass(db, { ctx: { ...other, grp: ctx.grp }, name: "x" })), { status: 403 });
});

test("a self-signup pupil joins an open class: new person in the class's group", async () => {
  const ctx = await teacherCtx();
  const c = await tx((db) => cl.createClass(db, { ctx, name: "Open class", joinPolicy: "open" }));
  const p = await tx((db) => su.completeSignup(db, { session: session("pupil", { birth_year_month: monthsAgo(15) }), user: user() }));
  const account = (await pool.query(`select * from account where id = $1`, [p.account_id])).rows[0];
  const j = await tx((db) => cl.joinClass(db, { account, joinCode: c.join_code.toLowerCase(), via: "material-shop" }));
  assert.equal(j.status, "active");
  assert.equal(j.group_id, ctx.grp);
  assert.notEqual(j.person_id, (await pool.query(`select id from person where account_id = $1 and group_id = $2`, [p.account_id, p.group_id])).rows[0].id);
  const caps = await capsFor(pool, j.person_id);
  assert.ok(caps.find((x) => x.r === "pupil").classes.includes(c.id));
});

test("a class that needs approval keeps the pupil waiting until the teacher says yes", async () => {
  const ctx = await teacherCtx();
  const c = await tx((db) => cl.createClass(db, { ctx, name: "Approval class" }));
  const p = await tx((db) => su.completeSignup(db, { session: session("pupil", { birth_year_month: monthsAgo(15) }), user: user() }));
  const account = (await pool.query(`select * from account where id = $1`, [p.account_id])).rows[0];
  const j = await tx((db) => cl.joinClass(db, { account, joinCode: c.join_code, via: "material-shop" }));
  assert.equal(j.status, "pending");
  assert.deepEqual(await capsFor(pool, j.person_id), []);
  const tctx = { ...ctx, caps: await capsFor(pool, ctx.sub) };
  await tx((db) => cl.decideJoin(db, { ctx: tctx, classId: c.id, personId: j.person_id, approve: true }));
  assert.ok((await capsFor(pool, j.person_id)).find((x) => x.r === "pupil").classes.includes(c.id));
  await assert.rejects(tx((db) => cl.joinClass(db, { account, joinCode: "NOPE99", via: "material-shop" })), { code: "no_such_class" });
});

// --- school invitations (teachers) -----------------------------------------------

const inv = await import("../src/invitations.js");

async function schoolWithAdmin() {
  const g = (await pool.query(`insert into "group" (kind, name, country_code) values ('school', $1, 'SA') returning id`, [`Inv school ${++n}`])).rows[0].id;
  const s = (await pool.query(`insert into school (group_id, name, short_code, country_code) values ($1,$2,$3,'SA') returning *`,
    [g, `Inv School ${n}`, `inv-${n}-${Date.now()}`])).rows[0];
  const acc = (await pool.query(`insert into account (keycloak_sub, email) values ($1,$2) returning id`, [randomUUID(), `adm${n}-${Date.now()}@example.test`])).rows[0].id;
  const pe = (await pool.query(`insert into person (account_id, group_id, given_name) values ($1,$2,'Adm') returning id`, [acc, g])).rows[0].id;
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'school_admin','active')`, [pe, s.id]);
  return { school: s, ctx: { sub: pe, acct: acc, grp: g, aud: "dino", caps: await capsFor(pool, pe) } };
}

test("only a school admin (or group owner/admin) of that school may invite", async () => {
  const { school, ctx } = await schoolWithAdmin();
  assert.match(inv.inviteCapacity(ctx, school), /^school_admin:school:/);
  const t = await teacherCtx();
  assert.equal(inv.inviteCapacity(t, school), null);
  assert.equal(inv.inviteCapacity({ ...ctx, grp: randomUUID() }, school), null);
});

test("a new teacher signs up from an invitation: teacher at the school, no solo group", async () => {
  const { school } = await schoolWithAdmin();
  const u = user();
  const made = await tx((db) => inv.createInvitation(db, { schoolId: school.id, email: u.email.toUpperCase() }));
  const found = await inv.findInvitation(pool, made.token);
  assert.equal(found.invitation.id, made.invitation.id);
  const r = await tx((db) => su.completeSignup(db, { session: session("teacher", { invitation_id: made.invitation.id }), user: u }));
  assert.equal(r.group_id, school.group_id);
  const kinds = (await pool.query(`select g.kind from person p join "group" g on g.id = p.group_id where p.account_id = $1`, [r.account_id])).rows.map((x) => x.kind);
  assert.deepEqual(kinds, ["school"]);
  const caps = await capsFor(pool, r.joined.person_id);
  assert.ok(caps.some((c) => c.r === "teacher" && c.school === school.id));
  assert.equal((await inv.findInvitation(pool, made.token)).error, "accepted");
});

test("an existing teacher (with their own solo space) accepts and keeps both groups", async () => {
  const { school } = await schoolWithAdmin();
  const u = user();
  const first = await tx((db) => su.completeSignup(db, { session: session("teacher"), user: u }));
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
  const old = await tx((db) => inv.createInvitation(db, { schoolId: school.id, email: u.email }));
  const made = await tx((db) => inv.createInvitation(db, { schoolId: school.id, email: u.email }));
  assert.equal((await inv.findInvitation(pool, old.token)).error, "revoked");
  await assert.rejects(tx((db) => su.completeSignup(db, { session: session("teacher", { invitation_id: made.invitation.id }), user: user() })),
    { code: "invitation_email_mismatch" });
  await tx((db) => su.completeSignup(db, { session: session("teacher", { invitation_id: made.invitation.id }), user: u }));
  await assert.rejects(tx((db) => inv.createInvitation(db, { schoolId: school.id, email: u.email })), { code: "already_member" });
  await assert.rejects(tx((db) => inv.createInvitation(db, { schoolId: school.id, email: "not-an-email" })), { code: "bad_email" });
  assert.equal(inv.maskEmail("jane.doe@bisak.org"), "j***@bisak.org");
});
