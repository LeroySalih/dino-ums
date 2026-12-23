// UMS sign-up in line with the company GDPR plan (Leroy, Dec 21 2026;
// docs/design/18-gdpr-sign-up.md): what a class join asks for (rule 2), the
// recorded age check (rule 10), parents' own accounts and the home accounts
// they set up for children (rules 5, 7, 10, 11, 13, 25), and a teacher signing
// up a new school with the data agreement (rules 11, 25). Made-up people only.
import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const su = await import("../src/signup.js");
const ss = await import("../src/selfsignup.js");
const ha = await import("../src/homeaccounts.js");
const pa = await import("../src/parents.js");
const ag = await import("../src/agreements.js");
const inv = await import("../src/invitations.js");
const cl = await import("../src/classes.js");
const lg = await import("../src/legal.js");
const { capsFor } = await import("../src/caps.js");
const { billingCapacity, assertSchoolGroup } = await import("../src/billing.js");
const { schoolSettings } = await import("../src/schoolsettings.js");
const { web } = await import("../src/web.js");
const { createWebSession } = await import("../src/websession.js");
const inst = await import("../src/installation.js");

let n = 0, base, server;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const SA = inst.readInstallation({});
const UK = inst.readInstallation({ UMS_INSTALLATION: "uk", UMS_HOSTING_REGION: "GB", UMS_BACKUP_REGION: "GB" });
const versions = () => lg.currentVersions();
const uname = (p = "u") => `${p}_${++n}_${Date.now() % 100000}`;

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

before(async () => {
  await migrate({ log: () => {} });
  const app = express();
  app.use(express.json());
  app.use("/signup", su.signup);
  app.use(web);
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.code ?? "internal", message: err.message }));
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(() => { inst._setInstallation(SA); });
after(async () => { inst._setInstallation(SA); server?.close(); await pool.end(); });

const get = (path, cookie) => fetch(base + path, { headers: cookie ? { cookie } : {}, redirect: "manual" });
const post = (path, form, cookie) => fetch(base + path, { method: "POST", redirect: "manual",
  headers: { "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(form) });
async function webCookie(accountId) {
  let cookie;
  const res = { cookie: (name, value) => { cookie = `${name}=${value}`; } };
  const s = await createWebSession(pool, res, { accountId });
  return { cookie, csrf: s.csrf };
}

async function adult({ verified = true, email } = {}) {
  return one(`insert into account (keycloak_sub, email, display_name, email_verified_at) values ($1,$2,'Pat Parent', case when $3 then now() end) returning *`,
    [randomUUID(), email ?? `adult${++n}-${Date.now()}@example.test`, verified]);
}

/** A verified school with its agreement, an admin, a teacher with class 7A, and the class's join code. */
async function school({ names = false, email = false } = {}) {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school', $1, 'SA') returning id`, [`G school ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification, join_ask_names, join_ask_email)
                       values ($1,$2,$3,'SA','verified',$4,$5) returning *`, [g, `G School ${n}`, `g-${n}-${Date.now()}`, names, email]);
  await pool.query(`insert into subscription (group_id, plan_code, status, source) values ($1,'free','active','default')`, [g]);
  const mk = async (role, given) => {
    const acc = await adult();
    const pe = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,$3,'Zed') returning id`, [acc.id, g, given])).id;
    await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,$3,'active')`, [pe, s.id, role]);
    return { account: acc, personId: pe };
  };
  const admin = await mk("school_admin", "Ada");
  const teacher = await mk("teacher", "Tom");
  await tx((db) => ag.recordAgreement(db, { groupId: g, signerPersonId: admin.personId, role: "Principal" }));
  const code = `J${String(++n).padStart(5, "0")}`.slice(0, 8);
  const cls = await one(`insert into class (school_id, group_id, name, code, join_code, join_policy) values ($1,$2,'7A','7A',$3,'approval') returning *`, [s.id, g, code]);
  await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,'teacher','active')`, [cls.id, teacher.personId]);
  const ctx = async (who) => ({ sub: who.personId, acct: who.account.id, grp: g, aud: "dino", caps: await capsFor(pool, who.personId) });
  return { groupId: g, school: s, admin, teacher, cls, ctx };
}

// --- 1. a class link or join code asks only for a username and a password (rule 2) ---------

test("join: a new school asks for no names and offers no email; the pupil keeps only an id, a username, a password and the class", async () => {
  const t = await school();
  const page = await (await get(`/signup/join/${t.cls.join_code}`)).text();
  assert.doesNotMatch(page, /name="given_name"|name="family_name"/, "no name boxes");
  assert.doesNotMatch(page, /Username, email or school ID/, "no email offered");
  const kc = fakeKeycloak();
  await assert.rejects(su.createJoiningPupil({ code: t.cls.join_code, login: "kid@example.test", password: "pupil-pass-1", kc }), { code: "email_not_offered" });
  const login = uname("kid");
  // Names sent anyway are dropped: the school didn't ask for them.
  const made = await su.createJoiningPupil({ code: t.cls.join_code, login, password: "pupil-pass-1", given: "Not", family: "Asked", kc });
  const acc = await one(`select email, username, display_name from account where id = $1`, [made.account_id]);
  assert.deepEqual(acc, { email: null, username: login, display_name: null });
  const p = await one(`select given_name, family_name from person where id = $1`, [made.person_id]);
  assert.deepEqual(p, { given_name: null, family_name: null });
  assert.equal([...kc.users.values()][0].firstName, undefined);
  assert.equal((await one(`select count(*)::int as n from class_member where person_id = $1 and class_id = $2`, [made.person_id, t.cls.id])).n, 1);
  assert.equal(su.checkPupilForm({ login, password: "pupil-pass-1", password2: "pupil-pass-1", askNames: false, allowEmail: false }), null);
  assert.match(su.checkPupilForm({ login: "a@b.test", password: "pupil-pass-1", password2: "pupil-pass-1", askNames: false, allowEmail: false }), /not an email/);
});

test("join: a school that switches names and email on gets them, and the setting is the school admin's", async () => {
  const t = await school({ names: true, email: true });
  const page = await (await get(`/signup/join/${t.cls.join_code}`)).text();
  assert.match(page, /name="given_name"/);
  assert.match(page, /Username, email or school ID/);
  assert.match(su.checkPupilForm({ login: "kid1", password: "pupil-pass-1", password2: "pupil-pass-1", askNames: true }), /first name/);
  const made = await su.createJoiningPupil({ code: t.cls.join_code, login: `kid${++n}@example.test`, password: "pupil-pass-1", given: "Sam", family: "Ray", kc: fakeKeycloak() });
  assert.ok((await one(`select email from account where id = $1`, [made.account_id])).email);
  const s = await schoolSettings(pool, t.school.id);
  assert.deepEqual(s.join, { names: true, email: true });
  const fresh = await one(`insert into "group" (kind, name, country_code) values ('school','Fresh','SA') returning id`);
  const f = await one(`insert into school (group_id, name, short_code, country_code) values ($1,'Fresh',$2,'SA') returning id`, [fresh.id, `fresh-${++n}-${Date.now()}`]);
  assert.deepEqual((await schoolSettings(pool, f.id)).join, { names: false, email: false }, "new schools start with both off");
});

// --- 2. self sign-up: the age check is recorded, the answer never is (rule 10) ----------------

test("self sign-up records which age check was passed, never the answer; no school, class or membership", async () => {
  inst._setInstallation(UK);
  ss._setKeycloak(fakeKeycloak());
  try {
    const made = await ss.createSelfSignedUpPupil({ given: "", email: `self${++n}-${Date.now()}@example.test`, login: uname("self"), password: "long-enough", legalVersions: versions() });
    const a = await one(`select * from account where id = $1`, [made.account_id]);
    assert.equal(a.age_check_method, ss.AGE_CHECK_METHOD);
    assert.equal(a.age_check_min_age, 13);
    assert.ok(a.age_check_at);
    assert.equal(a.display_name, null, "first name is optional");
    assert.ok(!Object.keys(a).some((k) => /birth/.test(k)), "no birth date column");
    assert.equal((await one(`select count(*)::int as n from membership m join person p on p.id = m.person_id where p.account_id = $1`, [a.id])).n, 0);
    assert.equal((await one(`select count(*)::int as n from class_member m join person p on p.id = m.person_id where p.account_id = $1`, [a.id])).n, 0);
    assert.deepEqual(await capsFor(pool, made.person_id), [{ r: "home_pupil" }]);
    // Picking a school stores only the choice: no school, no membership.
    const d = await one(`insert into school_directory (name, country_code, ref) values ('Westfield High', 'GB', $1) returning id`, [`ref-${++n}`]);
    const schoolsBefore = (await one(`select count(*)::int as n from school`)).n;
    await tx((db) => ss.pickSchool(db, a.id, d.id));
    assert.equal((await one(`select count(*)::int as n from school`)).n, schoolsBefore);
    assert.equal((await one(`select count(*)::int as n from membership m join person p on p.id = m.person_id where p.account_id = $1`, [a.id])).n, 0);
    assert.equal(ss.PICK_REPORT_MIN, 10);
    assert.equal(await tx((db) => ss.removePick(db, a.id)), true);
    assert.equal(await ha.homeSettingsCapacity(pool, a.id, made.group_id), "self");
    assert.deepEqual(await ha.homeSettings(pool, made.group_id), { leaderboards: false, rankings: false, sharing: false });
  } finally { ss._setKeycloak(null); }
});

// --- 3. parents' accounts and children's home accounts (rules 5, 7, 10, 11, 13, 25) ----------

const session = (kind, extra = {}) => ({ kind, legal_versions: versions(), client_ip: "10.1.2.3", app_code: null, ...extra });

test("parent sign-up needs a verified email; the account is an adult's with the time it was checked", async () => {
  const email = `parent${++n}@example.test`;
  await assert.rejects(tx((db) => su.completeSignup(db, { session: session("parent"), user: { sub: randomUUID(), email, email_verified: false } })), { code: "email_not_verified" });
  const r = await tx((db) => su.completeSignup(db, { session: session("parent"), user: { sub: randomUUID(), email, email_verified: true, given_name: "Pat", family_name: "Lee" } }));
  assert.equal(r.parent, true);
  const a = await one(`select * from account where id = $1`, [r.account_id]);
  assert.ok(a.email_verified_at && a.parent_signed_up_at);
  assert.equal(await pa.isPupilAccount(pool, a.id), false);
  assert.deepEqual((await pool.query(`select context from legal_acceptance where account_id = $1`, [a.id])).rows.map((x) => x.context), ["parent_signup", "parent_signup"]);
});

test("home accounts for children: only with the switch on, only from a verified parent; one home group, link and record per child", async () => {
  const kc = fakeKeycloak();
  const parent = await adult();
  const args = { parent, login: uname("child"), password: "child-pass-1", relationship: "mother", responsibility: true, versions: versions(), kc };
  inst._setInstallation(SA);
  await assert.rejects(ha.createHomeChild(args), { code: "parent_home_accounts_off" });
  inst._setInstallation(UK);
  await assert.rejects(ha.createHomeChild({ ...args, parent: await adult({ verified: false }) }), { code: "email_not_verified" });
  await assert.rejects(ha.createHomeChild({ ...args, responsibility: false }), { code: "bad_request" });
  const one1 = await ha.createHomeChild({ ...args, given: "Mia" });
  const two = await ha.createHomeChild({ ...args, login: uname("child"), relationship: "mother" });
  assert.notEqual(one1.group_id, two.group_id, "each child has their own home group");
  for (const c of [one1, two]) {
    const g = await one(`select kind from "group" where id = $1`, [c.group_id]);
    assert.equal(g.kind, "home");
    const link = await one(`select * from guardianship where id = $1`, [c.guardianship_id]);
    assert.equal(link.confirmed_via, "home_account");
    assert.equal(link.status, "active");
    const rec = await one(`select * from parent_acceptance where id = $1`, [c.acceptance_id]);
    assert.equal(rec.account_id, parent.id);
    assert.equal(rec.pupil_person_id, c.person_id);
    assert.equal(rec.confirmed_via, "home_account");
    assert.equal(rec.terms_version, versions().terms);
    assert.equal(rec.ip, null);
    await assert.rejects(pool.query(`update parent_acceptance set relationship = 'other' where id = $1`, [rec.id]), /locked|can't|cannot|not allowed|record/i);
    // The child: one home_pupil capacity, a pupil's account, can't pay.
    assert.deepEqual(await capsFor(pool, c.person_id), [{ r: "home_pupil" }]);
    assert.equal(await pa.isPupilAccount(pool, c.account_id), true);
    assert.equal(await billingCapacity(pool, { acct: c.account_id, grp: c.group_id, caps: [{ r: "home_pupil" }] }), null);
    // The parent: guardian of that child, owner and billing of that home group, can pay.
    const pc = await capsFor(pool, c.guardian_person_id);
    assert.deepEqual(pc.find((x) => x.r === "guardian").pupils, [c.person_id]);
    assert.ok(pc.some((x) => x.r === "group_owner") && pc.some((x) => x.r === "group_billing"));
    assert.ok(await billingCapacity(pool, { acct: parent.id, grp: c.group_id, caps: pc }));
    await assertSchoolGroup(pool, { id: c.group_id, kind: "home" });
    assert.equal(await ha.homeSettingsCapacity(pool, parent.id, c.group_id), "guardian");
    assert.equal(await ha.homeSettingsCapacity(pool, c.account_id, c.group_id), null, "a child set up by a parent doesn't change their own settings");
  }
  assert.equal(await pa.isPupilAccount(pool, parent.id), false, "the parent stays an adult");
  assert.equal((await ha.homeChildren(pool, parent.id)).length, 2);
  await assert.rejects(tx((db) => ha.setHomeSettings(db, { accountId: two.account_id, groupId: two.group_id, values: { leaderboards: true } })), { code: "forbidden" });
  await tx((db) => ha.setHomeSettings(db, { accountId: parent.id, groupId: two.group_id, values: { leaderboards: true } }));
  assert.deepEqual(await ha.homeSettings(pool, two.group_id), { leaderboards: true, rankings: false, sharing: false });
  assert.deepEqual(await ha.homeSettings(pool, one1.group_id), { leaderboards: false, rankings: false, sharing: false }, "each child has their own settings");
  inst._setInstallation(SA);
  await assert.rejects(assertSchoolGroup(pool, { id: one1.group_id, kind: "home" }), { code: "school_billing_only" });
  assert.equal(ss.homeAccountOff({ home_parent_account_id: parent.id }), "parent_home_accounts_off");
});

test("home data goes 90 days after a paid plan lapses, only after a reminder to the parent; renewing stops it", async () => {
  inst._setInstallation(UK);
  const parent = await adult();
  const c = await ha.createHomeChild({ parent, login: uname("lapse"), password: "child-pass-1", relationship: "father", responsibility: true, versions: versions(), kc: fakeKeycloak() });
  const day = 86_400_000, now = new Date();
  await pool.query(`insert into subscription (group_id, plan_code, status, source, starts_at, ends_at, ended_reason)
                    values ($1,'pro','expired','paddle', now() - interval '400 days', now() - interval '100 days', 'paid_period_lapsed')`, [c.group_id]);
  let plan = (await ha.planHomeLapses(pool, now)).find((p) => p.group_id === c.group_id);
  assert.equal(plan.due, "reminder");
  assert.deepEqual(plan.parent_emails, [parent.email]);
  // Preview (the default) sends and deletes nothing.
  const sent = [];
  const sendMail = async (m) => { sent.push(m); };
  let r = await ha.runHomeLapses({ mode: "preview", now, sendMail });
  assert.ok(r.reminded.some((x) => x.group_id === c.group_id && x.preview));
  assert.equal(sent.length, 0);
  // On: the reminder goes first, and the data waits at least 14 days after it.
  r = await ha.runHomeLapses({ mode: "on", now, sendMail });
  assert.equal(sent.filter((m) => m.to === parent.email).length, 1);
  assert.doesNotMatch(sent[0].text, /lapse_|child_|[0-9a-f]{8}-[0-9a-f]{4}/, "no ids or names in the email");
  plan = (await ha.planHomeLapses(pool, now)).find((p) => p.group_id === c.group_id);
  assert.equal(plan.due, "wait");
  r = await ha.runHomeLapses({ mode: "on", now: new Date(now.getTime() + 15 * day), sendMail });
  assert.ok(r.deleted.some((x) => x.group_id === c.group_id));
  assert.equal(await one(`select id from "group" where id = $1`, [c.group_id]), undefined);
  assert.equal(await one(`select id from account where id = $1`, [c.account_id]), undefined, "the child's account goes");
  assert.ok(await one(`select id from account where id = $1`, [parent.id]), "the parent's account stays");
  // A renewed plan stops it.
  const d = await ha.createHomeChild({ parent, login: uname("renew"), password: "child-pass-1", relationship: "father", responsibility: true, versions: versions(), kc: fakeKeycloak() });
  await pool.query(`insert into subscription (group_id, plan_code, status, source, starts_at, ends_at) values ($1,'pro','expired','paddle', now() - interval '400 days', now() - interval '100 days')`, [d.group_id]);
  await pool.query(`update subscription set status = 'cancelled' where group_id = $1 and source = 'default'`, [d.group_id]);
  await pool.query(`insert into subscription (group_id, plan_code, status, source, starts_at) values ($1,'pro','active','paddle', now())`, [d.group_id]);
  assert.equal((await ha.planHomeLapses(pool, now)).find((p) => p.group_id === d.group_id), undefined);
});

test("pages: a verified parent sets up a child, sees them, changes settings; the switch off hides it all", async () => {
  inst._setInstallation(UK);
  ha._setKeycloak(fakeKeycloak());
  try {
    const parent = await adult();
    const w = await webCookie(parent.id);
    assert.match(await (await get("/account", w.cookie)).text(), /Set up an account for my child at home/);
    const v = versions();
    const login = uname("kidweb");
    const res = await post("/account/children/new", { csrf: w.csrf, login, password: "child-pass-1", password2: "child-pass-1", relationship: "mother", responsibility: "yes",
      agree: `terms:${v.terms};privacy:${v.privacy}` }, w.cookie);
    assert.equal(res.status, 303, await res.text());
    const acct = await (await get("/account", w.cookie)).text();
    assert.match(acct, new RegExp(`username ${login}`));
    const [h] = await ha.homeChildren(pool, parent.id);
    const page = await (await get(`/account/children/${h.group_id}`, w.cookie)).text();
    assert.match(page, /Only you can buy a plan/);
    assert.equal((await post(`/account/children/${h.group_id}/settings`, { csrf: w.csrf, on: "sharing" }, w.cookie)).status, 303);
    assert.equal((await ha.homeSettings(pool, h.group_id)).sharing, true);
    const other = await webCookie((await adult()).id);
    assert.equal((await get(`/account/children/${h.group_id}`, other.cookie)).status, 404, "another parent can't open it");
    const unverified = await webCookie((await adult({ verified: false })).id);
    assert.equal((await get("/account/children/new", unverified.cookie)).status, 403);
    inst._setInstallation(SA);
    assert.equal((await get("/account/children/new", w.cookie)).status, 404);
    assert.doesNotMatch(await (await get("/account", w.cookie)).text(), /Set up an account for my child/);
  } finally { ha._setKeycloak(null); }
});

// --- 4. parents of school pupils: one code per child, same account (rule 11) --------------------

test("a parent with two children at a school uses one code for each on the same account; the school lists and removes each link", async () => {
  const t = await school();
  const mkPupil = async (login) => su.createJoiningPupil({ code: t.cls.join_code, login, password: "pupil-pass-1", kc: fakeKeycloak() });
  const a = await mkPupil(uname("sib")), b = await mkPupil(uname("sib"));
  for (const p of [a, b]) await pool.query(`update class_member set status = 'active' where person_id = $1`, [p.person_id]);
  for (const p of [a, b]) await pool.query(`update membership set status = 'active' where person_id = $1`, [p.person_id]);
  const parent = await adult();
  const out = [];
  for (const p of [a, b]) {
    const made = await tx(async (db) => pa.createParentCode(db, { ctx: await t.ctx(t.admin), pupilPersonId: p.person_id }));
    out.push(await tx((db) => pa.redeemParentCode(db, { account: parent, code: made.code, relationship: "father", responsibility: true, versions: versions() })));
  }
  assert.notEqual(out[0].guardianship_id, out[1].guardianship_id);
  assert.notEqual(out[0].acceptance_id, out[1].acceptance_id);
  assert.equal(out[0].guardian_person_id, out[1].guardian_person_id, "one parent person in the school's group");
  const links = await pa.schoolParentLinks(pool, t.school.id);
  assert.equal(links.links.length, 2);
  await tx((db) => pa.removeParentLink(db, { schoolId: t.school.id, guardianshipId: out[0].guardianship_id, actor: { via: "ums" } }));
  const caps = await capsFor(pool, out[1].guardian_person_id);
  assert.deepEqual(caps.find((c) => c.r === "guardian").pupils, [b.person_id], "only the other child is left");
  // A used code doesn't work a second time, for this or another child.
  const code = await tx(async (db) => pa.createParentCode(db, { ctx: await t.ctx(t.admin), pupilPersonId: a.person_id }));
  await tx((db) => pa.redeemParentCode(db, { account: parent, code: code.code, relationship: "father", responsibility: true, versions: versions() }));
  const another = await adult();
  await assert.rejects(tx((db) => pa.redeemParentCode(db, { account: another, code: code.code, relationship: "father", responsibility: true, versions: versions() })), { code: "bad_code" });
});

// --- 5. a teacher signs up a new school with the data agreement (rules 11, 25) -------------------

const schoolForm = () => ({ school_name: `Westfield High ${++n}`, website: "westfield-high.example", town: "Swansea", signer_name: "Dana Head",
  signer_role: "Headteacher", authorised: true, version: ag.currentAgreementVersion() });

test("school sign-up: unverified school, access rules on, signer as school admin, agreement recorded at once and locked", async () => {
  const email = `head${++n}@westfield-high.example`;
  const r = await tx((db) => su.completeSignup(db, { session: session("school", { school_form: schoolForm() }),
    user: { sub: randomUUID(), email, email_verified: true, given_name: "Dana", family_name: "Head" } }));
  const s = await one(`select * from school where id = $1`, [r.school.school.id]);
  assert.equal(s.verification, "unverified");
  assert.equal(s.access_rules, "on", "new schools start with access rules on (rule 3)");
  assert.equal(s.email_domain, "westfield-high.example");
  assert.equal(s.website, "https://westfield-high.example");
  assert.equal(s.signed_up_by_account, r.account_id);
  const m = await one(`select m.role, m.status from membership m join person p on p.id = m.person_id where p.account_id = $1 and m.school_id = $2`, [r.account_id, s.id]);
  assert.deepEqual(m, { role: "school_admin", status: "active" });
  const a = await one(`select * from school_agreement where group_id = $1`, [s.group_id]);
  assert.equal(a.signer_account_id, r.account_id);
  assert.equal(a.signer_name, "Dana Head");
  assert.equal(a.signer_role, "Headteacher");
  assert.equal(a.signer_authorised, true);
  assert.equal(a.version, ag.currentAgreementVersion());
  assert.equal(a.ip, "10.1.2.3");
  assert.equal(a.method, "online");
  assert.ok(a.signed_at);
  assert.equal((await ag.agreementState(pool, s.group_id)).state, "active", "in force at once");
  await assert.rejects(pool.query(`update school_agreement set signer_name = 'Someone else' where id = $1`, [a.id]), /./, "the record can't be edited");
  await assert.rejects(pool.query(`delete from school_agreement where id = $1`, [a.id]), /./, "or deleted");
  // Unverified: no teacher invitations, no classes, no join codes, until Leroy verifies it.
  const ctx = { sub: m && (await one(`select id from person where account_id = $1 and group_id = $2`, [r.account_id, s.group_id])).id, acct: r.account_id, grp: s.group_id, aud: "ums" };
  ctx.caps = await capsFor(pool, ctx.sub);
  await assert.rejects(tx((db) => inv.createInvitation(db, { schoolId: s.id, email: `t${n}@westfield-high.example`, actor: { via: "ums" } })), { code: "school_not_verified" });
  await assert.rejects(tx((db) => cl.createClass(db, { ctx, schoolId: s.id, name: "7A" })), { code: "school_not_verified" });
  await pool.query(`update school set verification = 'verified' where id = $1`, [s.id]);
  const made = await tx((db) => inv.createInvitation(db, { schoolId: s.id, email: `t${n}@westfield-high.example`, actor: { via: "ums" } }));
  assert.ok(made.invitation ?? made.id ?? made);
});

test("school sign-up refuses a personal email, an unchecked email, a missing 'I am authorised' tick and an old agreement version", async () => {
  const go = (form, user) => tx((db) => su.completeSignup(db, { session: session("school", { school_form: form }),
    user: { sub: randomUUID(), email: `x${++n}@westfield-high.example`, email_verified: true, ...user } }));
  await assert.rejects(go(schoolForm(), { email: `head${++n}@gmail.com` }), { code: "school_email_required" });
  await assert.rejects(go(schoolForm(), { email_verified: false }), { code: "email_not_verified" });
  await assert.rejects(go({ ...schoolForm(), authorised: false }, {}), /authorised/);
  await assert.rejects(go({ ...schoolForm(), version: "old" }, {}), /changed/);
  const kid = await su.createJoiningPupil({ code: (await school()).cls.join_code, login: uname("kid"), password: "pupil-pass-1", kc: fakeKeycloak() });
  const kidAcc = await one(`select * from account where id = $1`, [kid.account_id]);
  await pool.query(`update account set email = $2 where id = $1`, [kidAcc.id, `kid${n}@westfield-high.example`]);
  await assert.rejects(tx((db) => su.completeSignup(db, { session: session("school", { school_form: schoolForm() }),
    user: { sub: kidAcc.keycloak_sub, email: `kid${n}@westfield-high.example`, email_verified: true } })), { code: "adult_account_required" });
});

test("pages: the sign-up start page offers parents and new schools; the school form needs the tick", async () => {
  const start = await (await get("/signup")).text();
  assert.match(start, /\/signup\/parent/);
  assert.match(start, /\/signup\/school/);
  const form = await (await get("/signup/school")).text();
  assert.match(form, /I am authorised to sign this data agreement for the school/);
  assert.match(form, new RegExp(`version ${ag.currentAgreementVersion().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  const v = versions();
  const res = await post("/signup/school", { ...schoolForm(), authorised: "", agree: `terms:${v.terms};privacy:${v.privacy}` });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /authorised/);
  const parent = await (await get("/signup/parent")).text();
  assert.match(parent, /one code for each child/);
});

test("older pupils: school pupils from Year 9, pupils who signed up alone yes, children set up by a parent no", async () => {
  const t = await school();
  const p = await su.createJoiningPupil({ code: t.cls.join_code, login: uname("yr"), password: "pupil-pass-1", kc: fakeKeycloak() });
  assert.equal(await ha.isOlderPupil(pool, p.person_id), false, "unknown year: not older");
  await pool.query(`update class set year_group = 8 where id = $1`, [t.cls.id]);
  assert.equal(await ha.isOlderPupil(pool, p.person_id), false);
  await pool.query(`update class set year_group = 9 where id = $1`, [t.cls.id]);
  await pool.query(`update class_member set status = 'active' where person_id = $1`, [p.person_id]);
  assert.equal(await ha.isOlderPupil(pool, p.person_id), true);
  assert.equal(ha.OLDER_PUPIL_FROM_YEAR, 9);
  inst._setInstallation(UK);
  const c = await ha.createHomeChild({ parent: await adult(), login: uname("hc"), password: "child-pass-1", relationship: "other", responsibility: true, versions: versions(), kc: fakeKeycloak() });
  assert.equal(await ha.isOlderPupil(pool, c.person_id), false);
});
