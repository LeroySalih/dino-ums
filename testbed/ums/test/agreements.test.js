// School data agreements, the verification email check, approved apps and the
// school admin pages. Against a throwaway *_test database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { schoolFlowsOn } from "./flows.mjs";
import { randomUUID, createHash, randomBytes } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const ag = await import("../src/agreements.js");
const cl = await import("../src/classes.js");
const inv = await import("../src/invitations.js");
const { capsFor } = await import("../src/caps.js");

let n = 0;
const { asAdmin } = await import("./asadmin.js");
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];

async function account(email = `ag${++n}-${Date.now()}@example.test`) {
  return (await one(`insert into account (keycloak_sub, email) values ($1,$2) returning *`, [randomUUID(), email]));
}
/** A verified school with a school admin and a teacher with one class. No agreement. */
async function school({ verified = true } = {}) {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school', $1, 'SA') returning id`, [`Ag school ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification) values ($1,$2,$3,'SA',$4) returning *`,
    [g, `Ag School ${n}`, `ag-${n}-${Date.now()}`, verified ? "verified" : "unverified"]);
  await pool.query(`insert into subscription (group_id, plan_code, status, source) values ($1,'free','active','default')`, [g]);
  await pool.query(`insert into school_app (school_id, app_code) values ($1,'dino')`, [s.id]);
  const mk = async (role, given) => {
    const acc = await account();
    const pe = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,$3,'Zed') returning id`, [acc.id, g, given])).id;
    await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,$3,'active')`, [pe, s.id, role]);
    return { account: acc, personId: pe };
  };
  const admin = await mk("school_admin", "Ada");
  const teacher = await mk("teacher", "Tom");
  const ctx = async (who) => ({ sub: who.personId, acct: who.account.id, grp: g, aud: "dino", caps: await capsFor(pool, who.personId) });
  return { groupId: g, school: s, admin, teacher, ctx };
}

before(async () => { await migrate({ log: () => {} }); await schoolFlowsOn(pool); });
after(async () => { await pool.end(); });

test("no agreement: staff can set up, but no pupil joins", async () => {
  const t = await school();
  assert.equal((await ag.agreementState(pool, t.groupId)).state, "none");
  const cls = await tx(async (db) => cl.createClass(db, { ctx: asAdmin(await t.ctx(t.teacher)), name: "7A" }));
  const pupil = await account();
  await assert.rejects(tx((db) => cl.joinClass(db, { account: pupil, joinCode: cls.join_code, via: "dino" })),
    (e) => e.code === "school_agreement_required");
});

test("recorded interim agreement (placeholder text) turns pupil features on", async () => {
  const t = await school();
  const row = await tx((db) => ag.recordAgreement(db, { groupId: t.groupId, signerPersonId: t.admin.personId, role: "Principal", adminAccountId: t.admin.account.id }));
  assert.equal(row.is_interim, true, "placeholder version is interim");
  assert.equal(row.method, "recorded");
  assert.equal(row.signer_name, undefined, "no signer name in the public shape");
  const st = await ag.agreementState(pool, t.groupId);
  assert.equal(st.state, "active");
  const stored = await one(`select signer_name from school_agreement where id = $1`, [row.id]);
  assert.equal(stored.signer_name, "Ada Zed");

  const cls = await tx(async (db) => cl.createClass(db, { ctx: asAdmin(await t.ctx(t.teacher)), name: "8B" }));
  const pupil = await account();
  const joined = await tx((db) => cl.joinClass(db, { account: pupil, joinCode: cls.join_code, via: "dino", isNew: true }));
  assert.equal(joined.status, "pending");
  const ok = await tx(async (db) => cl.decideJoin(db, { ctx: await t.ctx(t.teacher), classId: cls.id, personId: joined.person_id, approve: true }));
  assert.equal(ok.status, "active");
});

test("a signer must be a person in the group", async () => {
  const t = await school(), other = await school();
  await assert.rejects(tx((db) => ag.recordAgreement(db, { groupId: t.groupId, signerPersonId: other.admin.personId, role: "Principal" })),
    (e) => e.status === 400);
});

test("online signing needs the current version, a name and a role", async () => {
  const t = await school();
  const base = { groupId: t.groupId, accountId: t.admin.account.id, personId: t.admin.personId, capacity: "school_admin", authorised: true };
  await assert.rejects(tx((db) => ag.signAgreement(db, { ...base, name: "Ada Zed", role: "Principal", version: "old" })), (e) => e.code === "not_current_version");
  await assert.rejects(tx((db) => ag.signAgreement(db, { ...base, name: "A", role: "Principal", version: ag.currentAgreementVersion() })), (e) => e.status === 400);
  const a = await tx((db) => ag.signAgreement(db, { ...base, name: "Ada Zed", role: "Principal", version: ag.currentAgreementVersion() }));
  assert.equal(a.method, "online");
  // Signing again replaces the one in force: still exactly one live.
  await tx((db) => ag.signAgreement(db, { ...base, name: "Ada Zed", role: "Principal", version: ag.currentAgreementVersion() }));
  assert.equal((await one(`select count(*)::int n from school_agreement where group_id = $1 and ended_at is null`, [t.groupId])).n, 1);
});

test("ending: 12 months read-only, no writes, and a new agreement restores everything", async () => {
  const t = await school();
  await tx((db) => ag.recordAgreement(db, { groupId: t.groupId, signerPersonId: t.admin.personId, role: "Principal" }));
  const cls = await tx(async (db) => cl.createClass(db, { ctx: asAdmin(await t.ctx(t.teacher)), name: "9C" }));
  const s = await tx((db) => ag.endAgreement(db, { groupId: t.groupId, reason: "left", actor: { accountId: t.admin.account.id, via: "test" } }));
  assert.equal(s.state, "read_only");
  const months = (new Date(s.read_only_until) - Date.now()) / (30.44 * 86400_000);
  assert.ok(months > 11.9 && months < 12.1, `about 12 months, got ${months}`);
  assert.equal((await one(`select delete_after from "group" where id = $1`, [t.groupId])).delete_after.toISOString(), s.delete_after);

  await assert.rejects(tx(async (db) => cl.createClass(db, { ctx: asAdmin(await t.ctx(t.teacher)), name: "10D" })), (e) => e.code === "school_read_only");
  await assert.rejects(tx((db) => inv.createInvitation(db, { schoolId: t.school.id, email: `x${n}@example.test` })), (e) => e.code === "school_read_only");
  await assert.rejects(tx(async (db) => cl.joinClass(db, { account: await account(), joinCode: cls.join_code, via: "dino" })), (e) => e.code === "school_read_only");
  await assert.rejects(tx((db) => ag.endAgreement(db, { groupId: t.groupId, actor: {} })), (e) => e.code === "no_agreement");

  await tx((db) => ag.recordAgreement(db, { groupId: t.groupId, signerPersonId: t.admin.personId, role: "Principal" }));
  assert.equal((await ag.agreementState(pool, t.groupId)).state, "active");
  assert.equal((await one(`select delete_after from "group" where id = $1`, [t.groupId])).delete_after, null);
  await tx(async (db) => cl.createClass(db, { ctx: asAdmin(await t.ctx(t.teacher)), name: "10D" }));
  const audit = await one(`select after from audit_log where group_id = $1 and action = 'agreement.sign' order by id desc limit 1`, [t.groupId]);
  assert.equal(audit.after.restored, true);
});

test("more than 12 months after the end: expired", async () => {
  const t = await school();
  await pool.query(`insert into school_agreement (group_id, version, method, signer_name, signer_role, signed_at, starts_at, ended_at)
                    values ($1,'v1','recorded','X','Principal', now() - interval '3 years', now() - interval '3 years', now() - interval '13 months')`, [t.groupId]);
  const st = await ag.agreementState(pool, t.groupId);
  assert.equal(st.state, "expired");
  await assert.rejects(ag.requirePupilData(pool, t.groupId), (e) => e.code === "school_read_only");
});

test("verification: a confirmed address on the school's own domain", async () => {
  assert.equal(ag.onDomain("head@alnoor.edu.sa", "alnoor.edu.sa"), true);
  assert.equal(ag.onDomain("head@mail.alnoor.edu.sa", "alnoor.edu.sa"), true);
  assert.equal(ag.onDomain("head@notalnoor.edu.sa", "alnoor.edu.sa"), false);
  assert.equal(ag.onDomain("head@gmail.com", "alnoor.edu.sa"), false);

  const t = await school({ verified: false });
  await assert.rejects(tx((db) => ag.startEmailCheck(db, { schoolId: t.school.id, email: "a@b.test" })), (e) => e.code === "no_email_domain");
  await pool.query(`update school set email_domain = 'alnoor.test', website = 'https://alnoor.test' where id = $1`, [t.school.id]);
  assert.deepEqual(ag.verificationGaps(await one(`select * from school where id = $1`, [t.school.id])), ["confirmed_school_email"]);
  await assert.rejects(tx((db) => ag.startEmailCheck(db, { schoolId: t.school.id, email: "head@gmail.com" })), (e) => e.code === "not_school_domain");

  const r = await tx((db) => ag.startEmailCheck(db, { schoolId: t.school.id, email: "Head@Alnoor.test" }));
  assert.equal(r.emailed, false, "no SMTP in tests: the link comes back");
  assert.match(r.url, /\/school-check\/[\w-]{20,}$/);
  const token = r.url.split("/").pop();
  await tx((db) => ag.confirmEmailCheck(db, token));
  await assert.rejects(tx((db) => ag.confirmEmailCheck(db, token)), (e) => e.code === "check_gone", "single use");
  const s = await one(`select * from school where id = $1`, [t.school.id]);
  assert.equal(s.contact_email, "head@alnoor.test");
  assert.deepEqual(ag.verificationGaps(s), []);
});

test("apps: only approved ones, switched on per school; the list downloads as CSV", async () => {
  const t = await school();
  await pool.query(`delete from school_app where school_id = $1`, [t.school.id]);
  const apps = await ag.schoolApps(pool, t.school.id);
  const dino = apps.find((a) => a.app === "dino");
  assert.ok(dino, "dino is approved");
  assert.equal(dino.enabled, false);
  assert.ok(!apps.some((a) => a.app === "ums" || a.app === "ums-admin"));
  assert.equal(await ag.appEnabledFor(pool, t.teacher.personId, "dino"), false);

  await tx((db) => ag.setSchoolApp(db, { schoolId: t.school.id, appCode: "dino", enabled: true, actor: { accountId: t.admin.account.id, via: "test" } }));
  assert.equal(await ag.appEnabledFor(pool, t.teacher.personId, "dino"), true);
  assert.equal(await ag.appEnabledFor(pool, t.teacher.personId, "material-shop"), false);

  await pool.query(`insert into app (code, name, keycloak_client_id) values ('unapproved-x','Unapproved X','x') on conflict do nothing`);
  await assert.rejects(tx((db) => ag.setSchoolApp(db, { schoolId: t.school.id, appCode: "unapproved-x", enabled: true, actor: {} })), (e) => e.code === "app_not_approved");

  const csv = ag.appsCsv(t.school, await ag.schoolApps(pool, t.school.id));
  assert.match(csv, /^App,Purpose,Data used,Switched on\r\n/);
  assert.match(csv, /DINO,Lessons, assignments|DINO,"Lessons, assignments/);
  assert.match(csv, /,yes\r\n/);
});

// --- the school admin pages (src/web.js), with a session made directly --------------------

const { web } = await import("../src/web.js");
let base, server;
before(async () => {
  const app = express();
  app.use(web);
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
  headers: { "content-type": "application/x-www-form-urlencoded", ...(s ? { cookie: s.cookie } : {}) }, body: new URLSearchParams(form) });

test("pages: sign-in needed; school admins only; sign, switch apps, download, end", async () => {
  const t = await school();
  const r0 = await get(`/school/${t.school.id}`);
  assert.equal(r0.status, 303);
  assert.match(r0.headers.get("location"), /^\/account\/sign-in\?next=%2Fschool%2F/);

  const teacher = await sessionFor(t.teacher.account.id);
  assert.equal((await get(`/school/${t.school.id}`, teacher)).status, 403);

  const s = await sessionFor(t.admin.account.id);
  const page = await get(`/school/${t.school.id}?section=agreement`, s);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cache-control"), "no-store");
  const html = await page.text();
  assert.match(html, /Not signed yet/);
  assert.match(html, /placeholder/);

  // No csrf: refused.
  assert.equal((await post(`/school/${t.school.id}/agreement`, s, { name: "Ada Zed", role: "Principal", version: ag.currentAgreementVersion(), authorised: "yes" })).status, 403);
  const signed = await post(`/school/${t.school.id}/agreement`, s, { csrf: s.csrf, name: "Ada Zed", role: "Principal", version: ag.currentAgreementVersion(), authorised: "yes" });
  assert.equal(signed.status, 303);
  assert.equal(signed.headers.get("location"), `/school/${t.school.id}?section=agreement&done=signed`, "back to the agreement section");
  assert.equal((await ag.agreementState(pool, t.groupId)).state, "active");

  assert.equal((await post(`/school/${t.school.id}/apps`, s, { csrf: s.csrf, app: "dino" })).status, 303);
  assert.equal(await ag.appEnabledFor(pool, t.teacher.personId, "dino"), true);
  const csv = await get(`/school/${t.school.id}/apps.csv`, s);
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get("content-disposition"), /attachment/);

  assert.equal((await post(`/school/${t.school.id}/agreement/end`, s, { csrf: s.csrf, confirm: "wrong" })).status, 400);
  assert.equal((await post(`/school/${t.school.id}/agreement/end`, s, { csrf: s.csrf, confirm: t.school.name })).status, 303);
  assert.equal((await ag.agreementState(pool, t.groupId)).state, "read_only");
  assert.match(await (await get(`/school/${t.school.id}`, s)).text(), /read-only/);
});

test("school email check page: a button, not the link, confirms", async () => {
  const t = await school({ verified: false });
  await pool.query(`update school set email_domain = 'check.test' where id = $1`, [t.school.id]);
  const r = await tx((db) => ag.startEmailCheck(db, { schoolId: t.school.id, email: "it@check.test" }));
  const path = new URL(r.url).pathname;
  assert.equal((await get(path)).status, 200);
  assert.equal((await one(`select contact_email_confirmed_at from school where id = $1`, [t.school.id])).contact_email_confirmed_at, null);
  assert.equal((await post(path, null, {})).status, 200);
  assert.ok((await one(`select contact_email_confirmed_at from school where id = $1`, [t.school.id])).contact_email_confirmed_at);
  assert.equal((await post(path, null, {})).status, 410);
});
