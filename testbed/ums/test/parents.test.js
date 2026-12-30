// GDPR day 6 (Leroy, Dec 20 2026): parent link codes (rule 11), locked
// agreement records (rule 25), adult-only payments and free/paid pupil
// sign-up per app (rule 7). Against a throwaway *_test database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash, randomBytes } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { owner } = await import("./logins.js");
const { migrate } = await import("../src/migrate.js");
const pa = await import("../src/parents.js");
const ag = await import("../src/agreements.js");
const lg = await import("../src/legal.js");
const rec = await import("../src/records.js");
const { capsFor } = await import("../src/caps.js");
const { billingCapacity } = await import("../src/billing.js");
const { createApp } = await import("../src/apps.js");

let n = 0;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const versions = () => lg.currentVersions();

async function account(extra = {}) {
  return one(`insert into account (keycloak_sub, email, display_name) values ($1,$2,$3) returning *`,
    [randomUUID(), extra.email ?? `pa${++n}-${Date.now()}@example.test`, extra.name ?? "Pat Parent"]);
}

/** A verified school with an agreement, a school admin, a teacher of 7A, a pupil in 7A and a pupil in 7B. */
async function school() {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school', $1, 'SA') returning id`, [`Pa school ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification) values ($1,$2,$3,'SA','verified') returning *`,
    [g, `Pa School ${n}`, `pa-${n}-${Date.now()}`]);
  await pool.query(`insert into subscription (group_id, plan_code, status, source) values ($1,'free','active','default')`, [g]);
  const mk = async (role, given) => {
    const acc = await account({ name: `${given} Zed` });
    const pe = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,$3,'Zed') returning id`, [acc.id, g, given])).id;
    await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,$3,'active')`, [pe, s.id, role]);
    return { account: acc, personId: pe };
  };
  const admin = await mk("school_admin", "Ada");
  const teacher = await mk("teacher", "Tom");
  const pupil = await mk("pupil", "Sara");
  const other = await mk("pupil", "Omar");
  const cls = async (name) => (await one(`insert into class (school_id, group_id, name, code) values ($1,$2,$3,$3) returning id`, [s.id, g, name])).id;
  const a7 = await cls("7A"), b7 = await cls("7B");
  await pool.query(`insert into class_member (class_id, person_id, role) values ($1,$2,'teacher'), ($1,$3,'pupil'), ($4,$5,'pupil')`,
    [a7, teacher.personId, pupil.personId, b7, other.personId]);
  await tx((db) => ag.recordAgreement(db, { groupId: g, signerPersonId: admin.personId, role: "Principal" }));
  const ctx = async (who) => ({ sub: who.personId, acct: who.account.id, grp: g, aud: "ums", caps: await capsFor(pool, who.personId) });
  return { groupId: g, school: s, admin, teacher, pupil, other, ctx };
}

const redeem = (acc, code, extra = {}) => tx((db) => pa.redeemParentCode(db, { account: acc, code, relationship: "mother", responsibility: true,
  versions: versions(), ip: "10.0.0.9", ...extra }));

before(async () => { await migrate({ log: () => {} }); });
after(async () => { await pool.end(); });

test("codes: well formed, typed loosely, only a hash kept", async () => {
  const c = pa.newCode();
  assert.match(c, /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
  assert.equal(pa.normalizeCode(` ${c.toLowerCase().replace(/-/g, " ")} `), c.replace(/-/g, ""));
  assert.equal(pa.normalizeCode("ABCD-EFGH-JK0O"), null, "0 and O are never in a code");
  const t = await school();
  const made = await tx(async (db) => pa.createParentCode(db, { ctx: await t.ctx(t.admin), pupilPersonId: t.pupil.personId }));
  assert.equal(made.pupil_name, "Sara Z.");
  const row = await one(`select * from parent_link_code where id = $1`, [made.code_id]);
  assert.notEqual(row.code_hash, made.code);
  assert.ok(!JSON.stringify(row).includes(made.code.replace(/-/g, "")), "the code itself is not stored");
  const days = (new Date(row.expires_at) - Date.now()) / 86400_000;
  assert.ok(days > 29.9 && days < 30.1);
  const audit = await one(`select after from audit_log where action = 'parent_code.create' and target_id = $1`, [t.pupil.personId]);
  assert.ok(!JSON.stringify(audit.after).includes(made.code), "the code is not in the audit log");
});

test("a parent links with the code: guardianship, acceptance record, guardian token; the code works once", async () => {
  const t = await school();
  const made = await tx(async (db) => pa.createParentCode(db, { ctx: await t.ctx(t.admin), pupilPersonId: t.pupil.personId }));
  const parent = await account({ name: "Mona Zed" });
  const out = await redeem(parent, made.code.toLowerCase());
  assert.equal(out.pupil_person_id, t.pupil.personId);
  assert.equal(out.school_id, t.school.id);

  const g = await one(`select * from guardianship where id = $1`, [out.guardianship_id]);
  assert.equal(g.status, "active");
  assert.equal(g.confirmed_via, "school_code");
  assert.equal(g.confirmed_by, t.admin.personId);
  const person = await one(`select * from person where id = $1`, [g.guardian_person_id]);
  assert.equal(person.group_id, t.groupId);
  assert.equal(person.account_id, parent.id);
  const caps = await capsFor(pool, person.id);
  assert.deepEqual(caps.find((c) => c.r === "guardian").pupils, [t.pupil.personId]);

  // Rule 25: parent account, child, versions, how the link was confirmed, time. No IP address (Leroy, Dec 29 2026).
  const r = await one(`select * from parent_acceptance where id = $1`, [out.acceptance_id]);
  assert.equal(r.account_id, parent.id);
  assert.equal(r.pupil_person_id, t.pupil.personId);
  assert.equal(r.terms_version, versions().terms);
  assert.equal(r.privacy_version, versions().privacy);
  assert.equal(r.confirmed_via, "school_code");
  assert.equal(r.link_code_id, made.code_id);
  assert.equal(r.responsibility, true);
  assert.equal(r.ip, null);
  assert.equal((await one(`select ip from legal_acceptance where account_id = $1 and ip is not null limit 1`, [parent.id])).ip, "10.0.0.9", "the record of the Terms keeps it");
  assert.ok(r.accepted_at);
  const la = (await pool.query(`select context from legal_acceptance where account_id = $1`, [parent.id])).rows;
  assert.deepEqual(la.map((x) => x.context), ["parent_link", "parent_link"]);

  // Single use.
  await assert.rejects(redeem(await account(), made.code), (e) => e.code === "bad_code");
  const k = await one(`select used_at, used_by_account, guardianship_id from parent_link_code where id = $1`, [made.code_id]);
  assert.ok(k.used_at);
  assert.equal(k.used_by_account, parent.id);
  assert.deepEqual((await pa.myChildren(pool, parent.id)).map((c) => c.name), ["Sara Z."]);
});

test("a new code for the same pupil cancels the old one", async () => {
  const t = await school();
  const ctx = await t.ctx(t.admin);
  const first = await tx((db) => pa.createParentCode(db, { ctx, pupilPersonId: t.pupil.personId }));
  const second = await tx((db) => pa.createParentCode(db, { ctx, pupilPersonId: t.pupil.personId }));
  await assert.rejects(redeem(await account(), first.code), (e) => e.code === "bad_code");
  await redeem(await account(), second.code);
});

test("who may make codes: school admin, the pupil's own teacher; not another class's teacher or a pupil", async () => {
  const t = await school();
  await tx(async (db) => pa.createParentCode(db, { ctx: await t.ctx(t.teacher), pupilPersonId: t.pupil.personId }));
  await assert.rejects(tx(async (db) => pa.createParentCode(db, { ctx: await t.ctx(t.teacher), pupilPersonId: t.other.personId })),
    (e) => e.status === 403);
  await assert.rejects(tx(async (db) => pa.createParentCode(db, { ctx: await t.ctx(t.other), pupilPersonId: t.pupil.personId })),
    (e) => e.status === 403);
  const elsewhere = await school();
  await assert.rejects(tx(async (db) => pa.createParentCode(db, { ctx: await elsewhere.ctx(elsewhere.admin), pupilPersonId: t.pupil.personId })),
    (e) => e.status === 404);
});

test("pupil accounts can't link as parents", async () => {
  const t = await school();
  const ctx = await t.ctx(t.admin);
  const made = await tx((db) => pa.createParentCode(db, { ctx, pupilPersonId: t.pupil.personId }));
  await assert.rejects(redeem(t.other.account, made.code), (e) => e.code === "adult_account_required");
  await assert.rejects(redeem(t.pupil.account, made.code), (e) => e.code === "adult_account_required");
  assert.equal(await pa.isPupilAccount(pool, t.admin.account.id), false);
  assert.equal(await pa.isPupilAccount(pool, t.pupil.account.id), true);
});

test("the parent must tick responsibility, accept the current terms and say how they are related", async () => {
  const t = await school();
  const made = await tx(async (db) => pa.createParentCode(db, { ctx: await t.ctx(t.admin), pupilPersonId: t.pupil.personId }));
  const p = await account();
  await assert.rejects(redeem(p, made.code, { responsibility: false }), (e) => e.code === "responsibility_required");
  await assert.rejects(redeem(p, made.code, { versions: { terms: "old", privacy: "old" } }), (e) => e.code === "accept_current_terms");
  await assert.rejects(redeem(p, made.code, { versions: null }), (e) => e.code === "accept_current_terms");
  await assert.rejects(redeem(p, made.code, { relationship: "uncle" }), (e) => e.code === "bad_relationship");
  await redeem(p, made.code, { responsibility: "yes", relationship: "father" });
});

test("parent access switched off at the school: no codes, no links", async () => {
  const t = await school();
  const made = await tx(async (db) => pa.createParentCode(db, { ctx: await t.ctx(t.admin), pupilPersonId: t.pupil.personId }));
  await pool.query(`update school set parent_access = false where id = $1`, [t.school.id]);
  await assert.rejects(redeem(await account(), made.code), (e) => e.code === "parent_access_off");
  await assert.rejects(tx(async (db) => pa.createParentCode(db, { ctx: await t.ctx(t.admin), pupilPersonId: t.other.personId })),
    (e) => e.code === "parent_access_off");
});

test("no data agreement: no codes", async () => {
  const t = await school();
  await tx((db) => ag.endAgreement(db, { groupId: t.groupId, reason: "test", actor: { via: "test" } }));
  await assert.rejects(tx(async (db) => pa.createParentCode(db, { ctx: await t.ctx(t.admin), pupilPersonId: t.pupil.personId })),
    (e) => e.code === "school_read_only");
});

test("wrong codes are limited to 10 an hour per account", async () => {
  const p = await account();
  for (let i = 0; i < pa.MAX_TRIES_PER_HOUR; i++) {
    await assert.rejects(pa.redeemWithLimit({ account: p, code: pa.newCode(), relationship: "mother", responsibility: true, versions: versions() }),
      (e) => e.code === "bad_code");
  }
  await assert.rejects(pa.redeemWithLimit({ account: p, code: pa.newCode(), relationship: "mother", responsibility: true, versions: versions() }),
    (e) => e.status === 429);
});

test("the school lists links and open codes, removes a link and cancels a code", async () => {
  const t = await school();
  const ctx = await t.ctx(t.admin);
  const made = await tx((db) => pa.createParentCode(db, { ctx, pupilPersonId: t.pupil.personId }));
  const parent = await account({ name: "Mona Zed" });
  const out = await redeem(parent, made.code);
  const open = await tx((db) => pa.createParentCode(db, { ctx, pupilPersonId: t.other.personId }));

  const view = await pa.schoolParentLinks(pool, t.school.id);
  assert.deepEqual(view.links.map((l) => [l.pupil_name, l.parent_name, l.relationship]), [["Sara Z.", "Mona Z.", "mother"]]);
  assert.deepEqual(view.codes.map((c) => c.pupil_name), ["Omar Z."]);
  assert.ok(!JSON.stringify(view).includes("@"), "no emails");

  const actor = { accountId: t.admin.account.id, personId: t.admin.personId, capacity: "school_admin", via: "test" };
  await tx((db) => pa.removeParentLink(db, { schoolId: t.school.id, guardianshipId: out.guardianship_id, actor }));
  assert.equal((await one(`select status from guardianship where id = $1`, [out.guardianship_id])).status, "revoked");
  const r = await one(`select ended_at, ended_reason from parent_acceptance where id = $1`, [out.acceptance_id]);
  assert.ok(r.ended_at, "the acceptance record ends with the link");
  assert.equal(r.ended_reason, "link removed");
  assert.equal((await capsFor(pool, out.guardian_person_id)).some((c) => c.r === "guardian"), false);

  await tx((db) => pa.cancelParentCode(db, { schoolId: t.school.id, codeId: open.code_id, actor }));
  await assert.rejects(redeem(await account(), open.code), (e) => e.code === "bad_code");
  assert.equal((await pa.schoolParentLinks(pool, t.school.id)).codes.length, 0);
  // Another school can't remove this school's links.
  const elsewhere = await school();
  await assert.rejects(tx((db) => pa.removeParentLink(db, { schoolId: elsewhere.school.id, guardianshipId: out.guardianship_id, actor })), (e) => e.status === 404);
});

// --- locked records (rule 25) --------------------------------------------------------------

test("records: no edits, one end, no deletes until 6 years after the end, then the sweep deletes them", async () => {
  const t = await school();
  const made = await tx(async (db) => pa.createParentCode(db, { ctx: await t.ctx(t.admin), pupilPersonId: t.pupil.personId }));
  const out = await redeem(await account(), made.code);
  const id = out.acceptance_id;
  await assert.rejects(pool.query(`update parent_acceptance set terms_version = 'x' where id = $1`, [id]), /cannot be edited/);
  await assert.rejects(pool.query(`delete from parent_acceptance where id = $1`, [id]), /kept until 6 years/);
  await assert.rejects(owner.query(`truncate parent_acceptance`), /cannot be truncated/);
  await pool.query(`update parent_acceptance set ended_at = now(), ended_reason = 'test' where id = $1`, [id]);
  await assert.rejects(pool.query(`update parent_acceptance set ended_at = now() - interval '7 years' where id = $1`, [id]), /cannot be edited/,
    "the end can't be moved back to make it deletable");
  await assert.rejects(pool.query(`delete from parent_acceptance where id = $1`, [id]), /kept until 6 years/);

  const ag1 = await one(`select id from school_agreement where group_id = $1`, [t.groupId]);
  await assert.rejects(pool.query(`update school_agreement set signer_role = 'Janitor' where id = $1`, [ag1.id]), /cannot be edited/);
  await assert.rejects(pool.query(`delete from school_agreement where id = $1`, [ag1.id]), /kept until 6 years/);

  // A record that ended over 6 years ago goes in the sweep; a newer one stays.
  const oldId = (await one(`insert into parent_acceptance (account_id, guardian_person_id, pupil_person_id, group_id, relationship, terms_version,
      privacy_version, responsibility, confirmed_via, accepted_at, ended_at, ended_reason)
    values ($1,$1,$1,$1,'mother','t','p',true,'school_code', now() - interval '9 years', now() - interval '7 years', 'test') returning id`, [randomUUID()])).id;
  const purged = await tx((db) => rec.purgeOldRecords(db));
  assert.ok(purged.parent_acceptance >= 1);
  assert.equal((await pool.query(`select 1 from parent_acceptance where id = $1`, [oldId])).rowCount, 0);
  assert.equal((await pool.query(`select 1 from parent_acceptance where id = $1`, [id])).rowCount, 1);
});

test("deleting an account ends its records instead of deleting them", async () => {
  const a = await account();
  await tx((db) => lg.recordAcceptance(db, { accountId: a.id, versions: versions(), context: "test" }));
  await pool.query(`delete from account where id = $1`, [a.id]);
  const rows = (await pool.query(`select ended_at, ended_reason from legal_acceptance where account_id = $1`, [a.id])).rows;
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.ended_at && r.ended_reason === "account deleted"));
});

test("a school agreement records the signer's 'I am authorised' tick", async () => {
  const t = await school();
  const base = { groupId: t.groupId, accountId: t.admin.account.id, personId: t.admin.personId, capacity: "school_admin",
    name: "Ada Zed", role: "Principal", version: ag.currentAgreementVersion() };
  await assert.rejects(tx((db) => ag.signAgreement(db, base)), (e) => e.code === "authorisation_required");
  const a = await tx((db) => ag.signAgreement(db, { ...base, authorised: true, ip: "10.1.2.3" }));
  assert.equal(a.signer_authorised, true);
  const row = await one(`select signer_authorised, ip, signer_role, version, signed_at from school_agreement where id = $1`, [a.id]);
  assert.equal(row.signer_authorised, true);
  assert.equal(row.ip, "10.1.2.3");
  // The one it replaced was ended (allowed once), not changed otherwise.
  assert.equal((await one(`select count(*)::int n from school_agreement where group_id = $1 and ended_reason = 'replaced by a new agreement'`, [t.groupId])).n, 1);
});

// --- adults pay (rule 7) ---------------------------------------------------------------------

test("billing: pupils never manage or pay; school admins can", async () => {
  const t = await school();
  assert.ok(await billingCapacity(pool, await t.ctx(t.admin)));
  assert.equal(await billingCapacity(pool, await t.ctx(t.pupil)), null);
  // A school admin who is also a pupil somewhere (a sixth former helping out) still can't pay.
  const elsewhere = await school();
  await pool.query(`insert into person (account_id, group_id, given_name) values ($1,$2,'Ada')`, [t.admin.account.id, elsewhere.groupId]);
  const p2 = (await one(`select id from person where account_id = $1 and group_id = $2`, [t.admin.account.id, elsewhere.groupId])).id;
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'pupil','active')`, [p2, elsewhere.school.id]);
  assert.equal(await billingCapacity(pool, await t.ctx(t.admin)), null);
});

test("apps say whether pupil sign-up is free or paid", async () => {
  const code = `ps-${Date.now()}`;
  const a = await tx((db) => createApp(db, { code, name: "Paid app", pupil_signup: "paid" }));
  assert.equal(a.pupil_signup, "paid");
  const b = await tx((db) => createApp(db, { code: `${code}-f`, name: "Free app" }));
  assert.equal(b.pupil_signup, "free");
  await assert.rejects(tx((db) => createApp(db, { code: `${code}-x`, name: "X", pupil_signup: "maybe" })), (e) => e.status === 400);
});

// --- pages (src/web.js) -------------------------------------------------------------------------

const { web } = await import("../src/web.js");
let base, server;
before(async () => {
  const app = express();
  app.set("trust proxy", true);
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
  headers: { "content-type": "application/x-www-form-urlencoded", ...(s ? { cookie: s.cookie } : {}) }, body: new URLSearchParams({ csrf: s.csrf, ...form }) });

test("pages: the school admin finds a pupil, makes a code, the parent links, the school removes the link", async () => {
  const t = await school();
  const s = await sessionFor(t.admin.account.id);
  const sec = await (await get(`/school/${t.school.id}?section=parents&q=sar`, s)).text();
  assert.match(sec, /Make a parent code for Sara Z\./);
  assert.doesNotMatch(sec, /Omar/);
  assert.doesNotMatch(sec, /<select/, "a text filter, never a dropdown");

  const made = await post(`/school/${t.school.id}/parent-codes`, s, { pupil: t.pupil.personId });
  assert.equal(made.status, 200);
  const html = await made.text();
  const code = /data-parent-code>([A-Z0-9-]+)</.exec(html)[1];
  assert.match(html, /not shown again/);

  const parent = await account({ name: "Mona Zed" });
  const ps = await sessionFor(parent.id);
  const form = await (await get("/account/link-child", ps)).text();
  assert.match(form, /parental responsibility/);
  const agree = /name="agree" value="([^"]+)"/.exec(form)[1].replace(/&#39;/g, "'");
  const no = await post("/account/link-child", ps, { code, relationship: "mother", agree });
  assert.equal(no.status, 400, "responsibility not ticked");
  const ok = await post("/account/link-child", ps, { code, relationship: "mother", responsibility: "yes", agree });
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /linked to Sara Z\./);
  assert.match(await (await get("/account", ps)).text(), /My children[\s\S]*Sara Z\./);

  // A pupil can't open the parent page.
  assert.equal((await get("/account/link-child", await sessionFor(t.other.account.id))).status, 403);

  const list = await (await get(`/school/${t.school.id}?section=parents`, s)).text();
  const gid = new RegExp(`/school/${t.school.id}/parent-links/([0-9a-f-]{36})/remove`).exec(list)[1];
  const rm = await post(`/school/${t.school.id}/parent-links/${gid}/remove`, s, {});
  assert.equal(rm.status, 303);
  assert.equal((await one(`select status from guardianship where id = $1`, [gid])).status, "revoked");
  // Teachers can't open the school's parents page.
  assert.equal((await get(`/school/${t.school.id}?section=parents`, await sessionFor(t.teacher.account.id))).status, 403);
});

test("the school's admins are emailed once about new parent links, with no names, and again only for a new link", async () => {
  const t = await school(), quiet = await school();
  const ctx = await t.ctx(t.admin);
  const code = (pupil) => tx((db) => pa.createParentCode(db, { ctx, pupilPersonId: pupil.personId }));
  let sent = [];
  const run = (sendMail = async (m) => { sent.push(m); return true; }) =>
    pa.tellSchoolsOfLinks({ sendMail, publicUrl: "https://ums.example.test" });
  const mine = () => sent.filter((m) => m.text.includes(t.school.id));
  await run(); sent = [];

  await code(t.pupil);
  await run();
  assert.equal(sent.length, 0, "making a code is not a link");

  const parent = await account({ name: "Pat Parent" });
  const first = await redeem(parent, (await code(t.pupil)).code);
  const told = async () => (await one(`select school_told_at from guardianship where id = $1`, [first.guardianship_id])).school_told_at;
  await run(async () => { throw new Error("mail is down"); });
  await run(async () => false);
  assert.equal(await told(), null, "not sent, so still due");

  await run();
  assert.deepEqual(mine().map((m) => m.to), [t.admin.account.email], "the school admin only, not the teacher");
  assert.equal(mine()[0].subject, `A parent has linked to a pupil at ${t.school.name}`);
  assert.ok(mine()[0].text.includes(`https://ums.example.test/school/${t.school.id}?section=parents`));
  for (const m of sent) assert.doesNotMatch(m.subject + m.text, /Sara|Omar|Pat|Parent Z|Zed|@example/, "no names or emails");
  assert.ok(!sent.some((m) => m.text.includes(quiet.school.id)), "no other school is told");
  assert.ok(await told());

  sent = [];
  await run();
  assert.equal(sent.length, 0, "told once");

  // Removed, then linked again: a new link, so the school hears again. Two at once make one email.
  const actor = { accountId: t.admin.account.id, personId: t.admin.personId, capacity: "school_admin", via: "ums" };
  await tx((db) => pa.removeParentLink(db, { schoolId: t.school.id, guardianshipId: first.guardianship_id, actor }));
  await redeem(parent, (await code(t.pupil)).code);
  await redeem(await account(), (await code(t.other)).code);
  await run();
  assert.equal(mine().length, 1);
  assert.equal(mine()[0].subject, `2 parents have linked to pupils at ${t.school.name}`);
});
