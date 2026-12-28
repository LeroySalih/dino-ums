// Exports (school admin, teacher link, own data), logged pupil password
// resets with a notice at next sign-in, and school ID logins.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const ex = await import("../src/exports.js");
const nt = await import("../src/notices.js");
const ag = await import("../src/agreements.js");
const su = await import("../src/signup.js");

let n = 0;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];

/** A verified school on school.test with an agreement, a teacher with two classes (one pupil each) and another teacher's class. */
async function school({ domain = "school.test" } = {}) {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'SA') returning id`, [`Ex ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification, email_domain) values ($1,$2,$3,'SA','verified',$4) returning *`,
    [g, `Ex School ${n}`, `ex-${n}-${Date.now()}`, domain]);
  await pool.query(`insert into school_agreement (group_id, version, method, signer_name, signer_role) values ($1,'t','recorded','X','Principal')`, [g]);
  const mk = async (role, email, given = "Pat") => {
    const acc = await one(`insert into account (keycloak_sub, email, username, created_at) values ($1,$2,$3, now() - interval '30 days') returning *`, [randomUUID(), email, email ? null : `ex${++n}`]);
    const p = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,$3,'Quinn') returning id`, [acc.id, g, given])).id;
    await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,$3,'active')`, [p, s.id, role]);
    return { account: acc, personId: p };
  };
  const teacher = await mk("teacher", `t${++n}@${domain}`, "Tom");
  const other = await mk("teacher", `o${++n}@${domain}`, "Oli");
  const admin = await mk("school_admin", `a${++n}@${domain}`, "Ada");
  const cls = async (t, name) => {
    const c = (await one(`insert into class (school_id, group_id, name) values ($1,$2,$3) returning id`, [s.id, g, name])).id;
    await pool.query(`insert into class_member (class_id, person_id, role) values ($1,$2,'teacher')`, [c, t.personId]);
    const pupil = await mk("pupil", null, "Kim");
    await pool.query(`insert into class_member (class_id, person_id, role) values ($1,$2,'pupil')`, [c, pupil.personId]);
    await pool.query(`insert into activity_event (app_code, idempotency_key, group_id, class_id, person_id, event_type, occurred_at) values ('dino',$1,$2,$3,$4,'activity_completed',now())`,
      [randomUUID(), g, c, pupil.personId]);
    return { id: c, pupil };
  };
  const c1 = await cls(teacher, "7A"), c2 = await cls(teacher, "7B"), c3 = await cls(other, "8C");
  return { groupId: g, school: s, teacher, other, admin, c1, c2, c3 };
}

const mailbox = [];
const sendMail = async (m) => { mailbox.push(m); return true; };
const tokenFrom = (m) => /\/export\/([\w-]+)/.exec(m.text)[1];

before(async () => { await migrate({ log: () => {} }); });
after(async () => { await pool.end(); });

test("school admin export: everything in the group, nothing from other groups", async () => {
  const t = await school(), other = await school();
  const d = await ex.schoolExport(pool, t.groupId);
  assert.equal(d.people.length, 6);
  assert.equal(d.classes.length, 3);
  assert.equal(d.activity.length, 3);
  assert.equal(d.data_agreements.length, 1);
  assert.ok(!d.people.some((p) => p.id === other.teacher.personId));
  assert.match(d.note, /exported from that app/);
});

test("teacher export: emailed link to the school address, own classes only, once, same account", async () => {
  const t = await school();
  mailbox.length = 0;
  const r = await tx((db) => ex.requestTeacherExport(db, { personId: t.teacher.personId, accountId: t.teacher.account.id, schoolId: t.school.id, sendMail }));
  assert.equal(r.export.classes, 2);
  assert.match(r.emailed_to, /^t\*\*\*@school\.test$/);
  assert.equal(mailbox.length, 1);
  assert.equal(mailbox[0].to, t.teacher.account.email);
  assert.ok(!mailbox[0].attachments, "a link, never a file");
  const hours = (new Date(r.export.expires_at) - Date.now()) / 3600_000;
  assert.ok(hours <= 24 && hours > 23.9);
  const token = tokenFrom(mailbox[0]);
  const stored = await one(`select token_hash from data_export where id = $1`, [r.export.id]);
  assert.notEqual(stored.token_hash, token, "only the hash is kept");

  await assert.rejects(tx((db) => ex.useExport(db, { token, accountId: t.other.account.id, sendMail })), (e) => e.code === "export_other_account");
  mailbox.length = 0;
  const out = await tx((db) => ex.useExport(db, { token, accountId: t.teacher.account.id, sendMail }));
  assert.equal(out.filename, "class-export.json");
  const d = out.data;
  assert.deepEqual(mailbox.map((m) => m.to), [t.admin.account.email], "the school's admins are told");
  assert.match(mailbox[0].text, /A teacher, Tom Q\., downloaded an export of 2 classes/);
  assert.doesNotMatch(mailbox[0].text, /Quinn|@/, "first name and initial only, no addresses");
  assert.deepEqual(d.classes.map((c) => c.name).sort(), ["7A", "7B"]);
  assert.equal(d.activity.length, 2);
  assert.ok(!d.members.some((m) => m.person_id === t.c3.pupil.personId));
  await assert.rejects(tx((db) => ex.useExport(db, { token, accountId: t.teacher.account.id, sendMail })), (e) => e.code === "export_used");
  assert.ok(await one(`select 1 as x from audit_log where action = 'export.download' and target_id = $1`, [r.export.id]));
});

test("teacher export: only to an address on the school's domain; expired links don't work", async () => {
  const t = await school();
  await pool.query(`update account set email = $2 where id = $1`, [t.teacher.account.id, `t${++n}@gmail.test`]);
  await assert.rejects(tx((db) => ex.requestTeacherExport(db, { personId: t.teacher.personId, accountId: t.teacher.account.id, schoolId: t.school.id, sendMail })),
    (e) => e.code === "no_school_email");
  await assert.rejects(tx((db) => ex.requestTeacherExport(db, { personId: t.admin.personId, accountId: t.admin.account.id, schoolId: t.school.id, sendMail })),
    (e) => e.code === "no_classes");
  await assert.rejects(tx((db) => ex.requestTeacherExport(db, { personId: t.other.personId, accountId: t.other.account.id, schoolId: t.school.id, sendMail: async () => false })),
    (e) => e.code === "email_not_configured");

  mailbox.length = 0;
  const r = await tx((db) => ex.requestTeacherExport(db, { personId: t.other.personId, accountId: t.other.account.id, schoolId: t.school.id, sendMail }));
  await pool.query(`update data_export set created_at = now() - interval '2 days', expires_at = now() - interval '1 day' where id = $1`, [r.export.id]);
  await assert.rejects(tx((db) => ex.useExport(db, { token: tokenFrom(mailbox[0]), accountId: t.other.account.id, sendMail })), (e) => e.code === "export_expired");
  assert.ok(await ex.sweepExports(pool) >= 1);
  assert.equal(await one(`select id from data_export where id = $1`, [r.export.id]), undefined, "expired links are deleted");
});

test("school admin export: an emailed single-use link, only for school admins, admins told on download", async () => {
  const t = await school();
  await assert.rejects(tx((db) => ex.requestSchoolExport(db, { personId: t.teacher.personId, accountId: t.teacher.account.id, schoolId: t.school.id, sendMail })),
    (e) => e.code === "not_school_admin");
  mailbox.length = 0;
  const r = await tx((db) => ex.requestSchoolExport(db, { personId: t.admin.personId, accountId: t.admin.account.id, schoolId: t.school.id, sendMail }));
  assert.equal(mailbox.length, 1);
  assert.equal(mailbox[0].to, t.admin.account.email);
  assert.ok(!mailbox[0].attachments, "a link, never a file");
  assert.match(mailbox[0].text, /authenticator app code/);
  assert.match(r.emailed_to, /^a\*\*\*@school\.test$/);
  const token = tokenFrom(mailbox[0]);
  const req = await one(`select flag, flag_reason from audit_log where action = 'export.school_request' and target_id = $1`, [r.export.id]);
  assert.deepEqual(req, { flag: "warn", flag_reason: "bulk export asked for" });

  // A second school admin; both are told about the download.
  const acc = await one(`insert into account (keycloak_sub, email, created_at) values ($1,$2, now() - interval '30 days') returning id, email`, [randomUUID(), `a2-${++n}@school.test`]);
  const p2 = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Bea','Moss') returning id`, [acc.id, t.groupId])).id;
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'school_admin','active')`, [p2, t.school.id]);
  await assert.rejects(tx((db) => ex.useExport(db, { token, accountId: acc.id, sendMail })), (e) => e.code === "export_other_account");
  mailbox.length = 0;
  const out = await tx((db) => ex.useExport(db, { token, accountId: t.admin.account.id, sendMail }));
  assert.equal(out.kind, "school");
  assert.equal(out.data.people.length, 7);
  assert.match(out.filename, /-export\.json$/);
  assert.deepEqual(mailbox.map((m) => m.to).sort(), [t.admin.account.email, acc.email].sort());
  assert.match(mailbox[0].text, /A school admin, Ada Q\., downloaded an export of the whole school/);
  const dl = await one(`select flag, flag_reason, after from audit_log where action = 'export.download' and target_id = $1`, [r.export.id]);
  assert.equal(dl.flag, "warn");
  assert.deepEqual(dl.after, { kind: "school", school_id: t.school.id, people: 7, classes: 3 });

  // No longer a school admin: the link can't be used.
  const r2 = await tx((db) => ex.requestSchoolExport(db, { personId: t.admin.personId, accountId: t.admin.account.id, schoolId: t.school.id, sendMail }));
  await pool.query(`update membership set status = 'left' where person_id = $1 and role = 'school_admin'`, [t.admin.personId]);
  await assert.rejects(tx((db) => ex.useExport(db, { token: tokenFrom(mailbox.at(-1)), accountId: t.admin.account.id, sendMail })), (e) => e.code === "export_not_admin");
  assert.equal((await one(`select used_at from data_export where id = $1`, [r2.export.id])).used_at, null, "a refused download leaves the link unused");
  // That was the school's second export in a day, and a teacher's is its third (design rules 14 and 15).
  const second = await one(`select flag, flag_reason from audit_log where action = 'export.school_request' and target_id = $1`, [r2.export.id]);
  assert.deepEqual(second, { flag: "high", flag_reason: "bulk export asked for: 2 bulk exports from one school in 24 hours" });
  const r3 = await tx((db) => ex.requestTeacherExport(db, { personId: t.teacher.personId, accountId: t.teacher.account.id, schoolId: t.school.id, sendMail }));
  assert.match((await one(`select flag_reason from audit_log where action = 'export.request' and target_id = $1`, [r3.export.id])).flag_reason, /3 bulk exports from one school/);
});

test("own data: a pupil can download theirs, also after the school's agreement ended", async () => {
  const t = await school();
  await tx((db) => ag.endAgreement(db, { groupId: t.groupId, reason: "test", actor: {} }));
  const d = await ex.selfExport(pool, t.c1.pupil.account.id);
  assert.equal(d.account.id, t.c1.pupil.account.id);
  assert.equal(d.classes.length, 1);
  assert.equal(d.activity.length, 1);
});

test("password reset: temporary password, logged, and the pupil is told once", async () => {
  const t = await school();
  const calls = [];
  const kc = { setPassword: async (sub, value, opts) => calls.push({ sub, value, opts }) };
  const actor = { accountId: t.teacher.account.id, personId: t.teacher.personId, capacity: `teacher:class:${t.c1.id}`, via: "dino", groupId: t.groupId };
  const r = await tx((db) => nt.resetPupilPassword(db, { personId: t.c1.pupil.personId, actor, kc }));
  assert.match(r.temporary_password, /^[a-z2-9]{5}-[a-z2-9]{5}$/);
  assert.equal(calls[0].opts.temporary, true, "the pupil must choose a new one");
  assert.ok(await one(`select 1 as x from audit_log where action = 'pupil.reset_password' and target_id = $1`, [t.c1.pupil.personId]));

  const notes = await nt.unseenNotices(pool, t.c1.pupil.account.id);
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /^Your teacher \(Tom Q\.\) reset your password on \d{4}-\d{2}-\d{2}\./);
  assert.equal(await nt.markNoticesSeen(pool, t.c1.pupil.account.id), 1);
  assert.equal((await nt.unseenNotices(pool, t.c1.pupil.account.id)).length, 0);

  await assert.rejects(tx((db) => nt.resetPupilPassword(db, { personId: t.other.personId, actor, kc })), (e) => e.code === "not_a_pupil");
});

test("school ID instead of an email: <school>.<id> login, unique in the school", async () => {
  const t = await school();
  const code = "SID" + randomBytes(3).toString("hex").toUpperCase();
  await pool.query(`update class set join_code = $2 where id = $1`, [t.c1.id, code]);
  assert.equal(su.checkPupilForm({ login: "12345", schoolId: "12345", password: "long-pass-1", password2: "long-pass-1", given: "A", family: "B" }), null);
  assert.match(su.checkPupilForm({ login: "12 34", schoolId: "12 34", password: "long-pass-1", password2: "long-pass-1", given: "A", family: "B" }), /school ID/);

  const users = new Map();
  const kc = { findUserByUsername: async (u) => [...users.values()].find((x) => x.username === u) ?? null, findUserByEmail: async () => null,
    createUser: async (u) => { const id = randomUUID(); users.set(id, { id, ...u }); return id; }, deleteUser: async (id) => users.delete(id) };
  const r = await su.createJoiningPupil({ code, login: "s-1001", schoolId: "s-1001", password: "long-pass-1", given: "Sam", family: "Ray", kc });
  assert.equal(r.login, `${t.school.short_code}.s-1001`);
  const acc = await one(`select email, username from account where id = $1`, [r.account_id]);
  assert.equal(acc.email, null);
  assert.equal(acc.username, `${t.school.short_code}.s-1001`);
  assert.equal((await one(`select pupil_code from membership where person_id = $1 and role = 'pupil'`, [r.person_id])).pupil_code, "s-1001");
  await assert.rejects(su.createJoiningPupil({ code, login: "s-1001", schoolId: "s-1001", password: "long-pass-1", given: "X", family: "Y", kc }),
    (e) => e.code === "login_taken");
});

// --- pages -------------------------------------------------------------------------------

const { web } = await import("../src/web.js");
const mailer = await import("../src/mailer.js");
const pn = await import("../src/pupilnotice.js");
let base, server;
before(async () => {
  const app = express();
  app.use(web);
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.code ?? "internal", message: err.message }));
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());
/** A signed-in browser. mfa: minutes since it signed in with an authenticator app code (null = it didn't). */
async function sessionFor(accountId, { mfa = null } = {}) {
  const token = randomBytes(32).toString("base64url"), csrf = "c" + randomBytes(8).toString("hex");
  await pool.query(`insert into web_session (id_hash, account_id, csrf, expires_at, mfa_at) values ($1,$2,$3, now() + interval '1 hour',
                    case when $4::int is not null then now() - make_interval(mins => $4::int) end)`,
    [createHash("sha256").update(token).digest("hex"), accountId, csrf, mfa]);
  return { cookie: `ums_web=${token}`, csrf };
}
const get = (path, s) => fetch(base + path, { headers: s ? { cookie: s.cookie } : {}, redirect: "manual" });
const post = (path, s, form) => fetch(base + path, { method: "POST", redirect: "manual",
  headers: { "content-type": "application/x-www-form-urlencoded", ...(s ? { cookie: s.cookie } : {}) }, body: new URLSearchParams(form) });

test("pages: school export, own data, export link needs sign-in as the right account, notices shown once", async () => {
  const t = await school();
  const admin = await sessionFor(t.admin.account.id);
  const sx = await get(`/school/${t.school.id}/export.json`, admin);
  assert.equal(sx.status, 410, "no direct download any more");
  assert.match(await sx.text(), /Exports are emailed now/);
  assert.equal((await get(`/school/${t.school.id}/export.json`, await sessionFor(t.teacher.account.id))).status, 403);
  assert.match(await (await get(`/school/${t.school.id}?section=export`, admin)).text(), /Email me an export link/);

  // The school admin asks for a link; it comes by email.
  mailer._setSender(sendMail);
  try {
    mailbox.length = 0;
    assert.equal((await post(`/school/${t.school.id}/exports`, await sessionFor(t.teacher.account.id), {})).status, 403, "no csrf");
    const teacherS = await sessionFor(t.teacher.account.id);
    assert.equal((await post(`/school/${t.school.id}/exports`, teacherS, { csrf: teacherS.csrf })).status, 403, "school admins only");
    const asked = await post(`/school/${t.school.id}/exports`, admin, { csrf: admin.csrf });
    assert.equal(asked.status, 303);
    assert.match(asked.headers.get("location"), /done=export_sent/);
    assert.match(await (await get(asked.headers.get("location"), admin)).text(), /We emailed a link to a\*\*\*@school\.test/);
    assert.equal(mailbox.length, 1);
    const link = `/export/${tokenFrom(mailbox[0])}`;
    // Signed in, but without an authenticator app code: asked to sign in again with one.
    const confirm = await get(link, admin);
    assert.equal(confirm.status, 200);
    assert.ok((await confirm.text()).includes(`/account/confirm?next=${encodeURIComponent(link)}`));
    assert.match(await (await post(link, admin, { csrf: admin.csrf })).text(), /Confirm it/);
    const stale = await sessionFor(t.admin.account.id, { mfa: 30 });
    assert.match(await (await get(link, stale)).text(), /Confirm it/, "the code sign-in must be recent");
    const fresh = await sessionFor(t.admin.account.id, { mfa: 1 });
    assert.match(await (await get(link, fresh)).text(), /Download your school export/);
    assert.equal((await get(link, await sessionFor(t.teacher.account.id, { mfa: 1 }))).status, 403, "another account");
    mailbox.length = 0;
    const dl = await post(link, fresh, { csrf: fresh.csrf });
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get("content-disposition"), /-export\.json/);
    assert.equal((await dl.json()).classes.length, 3);
    assert.deepEqual(mailbox.map((m) => m.to), [t.admin.account.email], "the school's admins are told");
    assert.equal((await post(link, fresh, { csrf: fresh.csrf })).status, 410, "once only");
  } finally {
    mailer._setSender(null);
  }

  const pupil = await sessionFor(t.c1.pupil.account.id);
  const mine = await get(`/account/my-data.json`, pupil);
  assert.equal(mine.status, 200);
  assert.equal((await mine.json()).account.id, t.c1.pupil.account.id);

  mailbox.length = 0;
  await tx((db) => ex.requestTeacherExport(db, { personId: t.teacher.personId, accountId: t.teacher.account.id, schoolId: t.school.id, sendMail }));
  const path = `/export/${tokenFrom(mailbox[0])}`;
  assert.equal((await get(path)).status, 303, "sign-in first");
  assert.equal((await get(path, await sessionFor(t.admin.account.id, { mfa: 1 }))).status, 403, "another account");
  const me = await sessionFor(t.teacher.account.id, { mfa: 2 });
  assert.equal((await get(path, me)).status, 200);
  const dl = await post(path, me, { csrf: me.csrf });
  assert.equal(dl.status, 200);
  assert.equal((await dl.json()).classes.length, 2);
  assert.equal((await post(path, me, { csrf: me.csrf })).status, 410);

  const kc = { setPassword: async () => {} };
  await tx((db) => nt.resetPupilPassword(db, { personId: t.c1.pupil.personId, kc,
    actor: { accountId: t.teacher.account.id, personId: t.teacher.personId, capacity: "teacher:class:x", via: "dino", groupId: t.groupId } }));
  // A pupil sees the privacy notice first (GDPR day 8); the reset notice is still waiting after it.
  const first = await get(`/account`, pupil);
  assert.equal(first.headers.get("location"), "/account/pupil-notice");
  const st = await pn.pupilNoticeStatus(pool, t.c1.pupil.account.id);
  await tx((db) => pn.markPupilNoticeSeen(db, t.c1.pupil.account.id, st));
  assert.match(await (await get(`/account`, pupil)).text(), /reset your password/);
  assert.doesNotMatch(await (await get(`/account`, pupil)).text(), /reset your password/);
});

test("API: a school admin's app asks for an emailed link and never gets the data; the old download is gone", async () => {
  const { schoolRoutes } = await import("../src/schools.js");
  const { capsFor } = await import("../src/caps.js");
  const t = await school();
  let who = null;
  const app = express();
  app.use(express.json());
  app.use(schoolRoutes({ contextAuth: async (req, _res, next) => {
    req.ctx = { sub: who.personId, acct: who.account.id, grp: t.groupId, aud: "dino", caps: await capsFor(pool, who.personId) };
    next();
  } }));
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.code ?? "internal" }));
  const srv = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const url = `http://127.0.0.1:${srv.address().port}/v1/schools/${t.school.id}`;
  mailer._setSender(sendMail);
  try {
    who = t.teacher;
    assert.equal((await fetch(`${url}/exports`, { method: "POST" })).status, 403);
    who = t.admin;
    mailbox.length = 0;
    const r = await fetch(`${url}/exports`, { method: "POST" });
    assert.equal(r.status, 202);
    const body = await r.json();
    assert.equal(body.export.kind, "school");
    assert.ok(!("people" in body) && !("data" in body), "only where the link went");
    assert.equal(mailbox[0].to, t.admin.account.email);
    const old = await fetch(`${url}/export`);
    assert.equal(old.status, 410);
    assert.equal((await old.json()).error, "export_link_required");
    assert.equal((await one(`select via_app from audit_log where action = 'export.school_request' and target_id = $1`, [body.export.id])).via_app, "dino");
  } finally {
    mailer._setSender(null);
    srv.close();
  }
});
