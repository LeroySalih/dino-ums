// People at home: agreeing to a new version of the Terms at sign-in, closing
// their own account, and no "Buy a plan" (Leroy, Dec 27 2026; src/legal.js,
// src/closeaccount.js, src/web.js). Made-up people only.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const ca = await import("../src/closeaccount.js");
const ha = await import("../src/homeaccounts.js");
const lg = await import("../src/legal.js");
const { web } = await import("../src/web.js");
const { _setSender } = await import("../src/mailer.js");
const { appChanges } = await import("../src/changes.js");
const { planJobs } = await import("../src/retentionjobs.js");
const { ensurePerson } = await import("../src/people.js");
const { pupilNoticeStatus, markPupilNoticeSeen } = await import("../src/pupilnotice.js");
const { createWebSession } = await import("../src/websession.js");
const inst = await import("../src/installation.js");

const UK = { ...inst.readInstallation({ UMS_INSTALLATION: "uk", UMS_HOSTING_REGION: "GB", UMS_BACKUP_REGION: "GB" }), selfSignup: true, parentHomeAccounts: true, school: true };
const DAY = 86_400_000, OLD = { terms: "old-draft", privacy: "old-draft" };
let base, server, n = 0, mails = [], appCode;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const uniq = (p) => `${p}${++n}-${Date.now() % 1e7}`;
const agree = () => { const v = lg.currentVersions(); return `terms:${v.terms};privacy:${v.privacy}`; };

const kc = {
  off: new Set(), ended: [], failFor: null,
  findUserByUsername: async () => null, findUserByEmail: async () => null,
  createUser: async () => randomUUID(), deleteUser: async () => {}, withoutAccountPages: async () => {},
  async setEnabled(id, on) { if (!on && kc.failFor === id) throw new Error("keycloak is down"); on ? kc.off.delete(id) : kc.off.add(id); },
  endUserSessions: async (id) => { kc.ended.push(id); },
};

before(async () => {
  await migrate({ log: () => {} });
  inst._setInstallation(UK);
  ca._setKeycloak(kc); ha._setKeycloak(kc);
  _setSender(async (m) => { mails.push(m); return true; });
  appCode = `close-app-${Date.now()}`;
  await pool.query(`insert into app (code, name, keycloak_client_id, approved, self_signup, parent_home_accounts, purpose, data_used, return_urls) values ($1,'Sums App',$1,true,true,true,'p','d','{https://sums.example.test/}')`, [appCode]);
  const app = express();
  app.use(web);
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.message }));
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(() => { mails = []; kc.failFor = null; });
after(async () => { ca._setKeycloak(null); ha._setKeycloak(null); _setSender(null); inst._setInstallation(inst.readInstallation({})); server?.close(); await pool.end(); });

async function browser(accountId) {
  let cookie;
  const { csrf } = await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId });
  const go = async (path, init = {}) => {
    const r = await fetch(base + path, { redirect: "manual", ...init, headers: { cookie, ...init.headers } });
    return { status: r.status, to: r.headers.get("location"), html: (await r.text()).replaceAll("&#39;", "'") };
  };
  return { csrf, get: (p) => go(p), post: (p, form = {}) => go(p, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, ...form }) }) };
}

const accept = (id, versions = lg.currentVersions()) => tx((db) => lg.recordAcceptance(db, { accountId: id, versions, context: "test" }));
async function newParent({ versions } = {}) {
  const p = await one(`insert into account (keycloak_sub, email, email_verified_at, display_name, parent_signed_up_at) values ($1,$2, now(), 'Pat Lee', now()) returning *`, [randomUUID(), `${uniq("pat")}@example.test`]);
  await accept(p.id, versions);
  return p;
}
async function newChild(parent) {
  const login = uniq("kid_").replace("-", "_");
  const r = await ha.createHomeChild({ parent, login, password: "purple-kite-42", relationship: "guardian", responsibility: ha.PERMISSION.version, versions: lg.currentVersions() });
  return one(`select a.*, p.group_id, p.id as person_id from account a join person p on p.account_id = a.id where p.group_id = $1 and a.home_parent_account_id is not null`, [r.group_id]);
}
async function newPupil({ versions } = {}) {
  const a = await one(`insert into account (keycloak_sub, username, email, self_signed_up_at) values ($1,$2,$3, now()) returning *`, [randomUUID(), uniq("solo_").replace("-", "_"), `${uniq("solo")}@example.test`]);
  const g = await one(`insert into "group" (kind, name, country_code, created_by_account) values ('home','Home','GB',$1) returning id`, [a.id]);
  await pool.query(`insert into subscription (group_id, plan_code, status, source) values ($1,'free','active','default')`, [g.id]);
  await pool.query(`insert into person (account_id, group_id) values ($1,$2)`, [a.id, g.id]);
  await pool.query(`insert into app_access (account_id, app_code, status, source) values ($1,$2,'active','first_sign_in')`, [a.id, appCode]);
  await accept(a.id, versions);
  const st = await pupilNoticeStatus(pool, a.id);
  await tx((db) => markPupilNoticeSeen(db, a.id, { key_stage: st.key_stage, version: st.version, parent_can_see: st.parent_can_see }, { via: "ums" }));
  return { ...a, group_id: g.id };
}
async function newSchool() {
  const g = await one(`insert into "group" (kind, name, country_code) values ('school',$1,'GB') returning id`, [uniq("Close school ")]);
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification) values ($1,$2,$3,'GB','verified') returning id`, [g.id, uniq("Close School "), uniq("cs-")]);
  await pool.query(`insert into subscription (group_id, plan_code, status, source) values ($1,'free','active','default')`, [g.id]);
  return { id: s.id, group_id: g.id };
}

// --- a new version of the Terms ---------------------------------------------------------------

test("an older acceptance asks a parent and a self-signed-up pupil again; the old record stays", async () => {
  for (const make of [newParent, newPupil]) {
    const a = await make({ versions: OLD });
    const b = await browser(a.id);
    assert.equal((await b.get("/account")).to, "/account/terms");
    const ask = await b.get("/account/terms");
    assert.match(ask.html, /Our terms have changed/);
    assert.match(ask.html, /href="\/account\/close"/);
    assert.equal((await b.get("/account/my-data.json")).status, 200, "the data stays reachable without agreeing");
    assert.equal((await b.get("/account/close")).status, 200, "and so does closing");

    assert.match((await b.post("/account/terms")).to, /tick=needed/);
    assert.match((await b.get("/account/terms?tick=needed")).html, /Tick the box to carry on/);
    assert.match((await b.post("/account/terms", { agree: "terms:old-draft;privacy:old-draft" })).to, /^\/account\/terms\?/, "an old form is shown again");
    assert.equal((await one(`select count(*)::int n from legal_acceptance where account_id = $1`, [a.id])).n, 2, "nothing recorded yet");

    assert.equal((await b.post("/account/terms", { agree: agree() })).to, "/account");
    assert.equal((await b.get("/account")).status, 200);
    const rows = (await pool.query(`select version, context from legal_acceptance where account_id = $1 and document = 'terms' order by accepted_at`, [a.id])).rows;
    assert.deepEqual(rows, [{ version: "old-draft", context: "test" }, { version: lg.currentVersions().terms, context: "new_version" }]);
    assert.equal((await b.get("/account/terms")).to, "/account", "nothing left to ask");
  }
});

test("only one document changed: still asked; going back to a version agreed to before doesn't ask for ever", async () => {
  const a = await newParent({ versions: { ...lg.currentVersions(), privacy: "old-draft" } });
  assert.equal(await lg.homeTermsDue(pool, a.id), true);
  const b = await newParent();
  await accept(b.id, OLD);
  assert.equal(await lg.homeTermsDue(pool, b.id), false);
});

test("back to the app it came from, and never to another site", async () => {
  const a = await newPupil({ versions: OLD });
  const b = await browser(a.id);
  const to = "https://sums.example.test/play";
  assert.match((await b.get(`/account/terms?app=${appCode}&return_to=${encodeURIComponent(to)}`)).html, /value="https:\/\/sums\.example\.test\/play"/);
  assert.equal((await b.post("/account/terms", { app: appCode, return_to: to, agree: agree() })).to, to);
  assert.equal((await one(`select via from legal_acceptance where account_id = $1 and context = 'new_version' limit 1`, [a.id])).via, appCode);
  for (const q of [`app=${appCode}&return_to=https://evil.example.test/`, "next=https://evil.example.test/", "next=//evil.example.test"]) {
    assert.equal((await b.get(`/account/terms?${q}`)).to, "/account");
  }
});

test("a child a parent set up, a school pupil and staff who aren't parents are not stopped", async () => {
  const kid = await newChild(await newParent());
  assert.deepEqual([(await lg.acceptanceStatus(pool, kid.id)).applies, await lg.homeTermsDue(pool, kid.id)], [false, false]);
  const s = await newSchool();
  for (const [role, applies] of [["pupil", false], ["teacher", true]]) {
    const a = await one(`insert into account (keycloak_sub, email) values ($1,$2) returning *`, [randomUUID(), `${uniq(role)}@example.test`]);
    const p = await one(`insert into person (account_id, group_id) values ($1,$2) returning id`, [a.id, s.group_id]);
    await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,$3,'active')`, [p.id, s.id, role]);
    assert.equal((await lg.acceptanceStatus(pool, a.id)).applies, applies);
    assert.equal(await lg.homeTermsDue(pool, a.id), false);
  }
});

// --- closing your own account ------------------------------------------------------------------

test("a pupil who signed up alone closes their account: sign-in stops at once, everything goes 90 days later", async () => {
  const a = await newPupil();
  const b = await browser(a.id);
  assert.match((await b.get("/account")).html, /href="\/account\/close"/);
  assert.match((await b.get("/account/close")).html, /We delete everything in 90 days/);
  assert.equal((await one(`select status from account where id = $1`, [a.id])).status, "active", "looking changes nothing");
  assert.equal((await b.post("/account/close", { csrf: "wrong" })).status, 403);

  const done = await b.post("/account/close");
  assert.match(done.html, /Your account is closed/);
  assert.match((await b.get("/account")).to, /sign-in/);
  assert.ok(kc.off.has(a.keycloak_sub) && kc.ended.includes(a.keycloak_sub));
  const row = await one(`select status, closed_at, delete_after from account where id = $1`, [a.id]);
  assert.equal(row.status, "suspended");
  assert.equal(row.delete_after - row.closed_at, 90 * DAY);
  assert.deepEqual(mails.map((m) => m.to), [a.email]);
  assert.match(mails[0].text, /on \d{4}-\d\d-\d\d/);
  assert.equal((await appChanges(pool, appCode, { limit: 1000 })).changes.at(-1).change, "archived");

  const gone = [], at = row.delete_after.getTime(), deleteLogin = async (s) => gone.push(s);
  await ca.runClosedAccounts({ now: new Date(at - DAY), deleteLogin });
  assert.ok(await one(`select 1 from account where id = $1`, [a.id]), "never sooner");
  assert.ok((await ca.runClosedAccounts({ now: new Date(at + 1000), deleteLogin })).deleted.includes(a.id));
  assert.equal(await one(`select 1 from account where id = $1`, [a.id]), undefined);
  assert.equal(await one(`select 1 from "group" where id = $1`, [a.group_id]), undefined);
  assert.ok(gone.includes(a.keycloak_sub));
  const last = (await appChanges(pool, appCode, { limit: 1000 })).changes.at(-1);
  assert.deepEqual([last.change, last.reason], ["removed", "account_closed"]);
});

test("a parent closes their account: the home children close too, the child at a school stays", async () => {
  const parent = await newParent();
  const kids = [await newChild(parent), await newChild(parent)];
  const s = await newSchool();
  const pupil = await one(`insert into account (keycloak_sub, username) values ($1,$2) returning id`, [randomUUID(), uniq("sch")]);
  const pp = await one(`insert into person (account_id, group_id) values ($1,$2) returning id`, [pupil.id, s.group_id]);
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'pupil','active')`, [pp.id, s.id]);
  const gp = await tx((db) => ensurePerson(db, { accountId: parent.id, groupId: s.group_id, given: "Pat", family: "Lee" }));
  await pool.query(`insert into guardianship (guardian_person_id, pupil_person_id, relationship, status) values ($1,$2,'guardian','active')`, [gp.id, pp.id]);

  const b = await browser(parent.id);
  const ask = await b.get("/account/close");
  for (const k of kids) assert.ok(ask.html.includes(k.username));
  assert.match(ask.html, /no longer linked to your child at their school/);

  // Keycloak fails on the parent's own login, the last one: nothing is closed.
  kc.failFor = parent.keycloak_sub;
  assert.equal((await b.post("/account/close")).status, 500);
  assert.equal((await one(`select count(*)::int n from account where (id = $1 or home_parent_account_id = $1) and status = 'active'`, [parent.id])).n, 3);
  assert.ok(kids.every((k) => !kc.off.has(k.keycloak_sub)), "the children's logins are back on");
  kc.failFor = null; mails = [];

  assert.match((await b.post("/account/close")).html, /your children's home accounts/);
  assert.ok([parent, ...kids].every((x) => kc.off.has(x.keycloak_sub)));
  assert.equal(mails.length, 1, "one email, not one for each child");
  assert.equal((await one(`select status from guardianship where guardian_person_id = $1`, [gp.id])).status, "revoked");

  const later = new Date(Date.now() + 90 * DAY + 60_000);
  const due = async () => { const { jobs } = await planJobs(pool, later); return ["home_ended", "home_closed"].map((k) => jobs.find((j) => j.key === k).due); };
  const [ended, closed] = await due(); // what the Retention page shows
  assert.ok(ended >= 2);
  assert.equal((await ca.runClosedAccounts({ now: later })).deleted.includes(parent.id), false, "waits for the children's accounts");
  await ha.runEndedHomes({ now: later });
  const [endedLeft, closedNow] = await due();
  assert.equal(endedLeft, 0);
  assert.ok(closedNow >= 1, `the parent's account is due once the children's have gone (${closed} before)`);
  assert.ok((await ca.runClosedAccounts({ now: later })).deleted.includes(parent.id));
  assert.deepEqual(await due(), [0, 0]);
  assert.equal((await one(`select count(*)::int n from account where id = any($1::uuid[])`, [[parent.id, ...kids.map((k) => k.id)]])).n, 0);
  assert.equal(await one(`select 1 from person where id = $1`, [gp.id]), undefined, "the parent's record at the school goes too");
  assert.ok(await one(`select 1 from account where id = $1 and status = 'active'`, [pupil.id]), "the school pupil stays");
});

test("a paid plan is cancelled; if Paddle can't be reached the account still closes and says so", async () => {
  for (const [works, plan] of [[true, "cancelled"], [false, "not_cancelled"]]) {
    const parent = await newParent(), kid = await newChild(parent), asked = [];
    await pool.query(`update subscription set status = 'cancelled' where group_id = $1`, [kid.group_id]);
    await pool.query(`insert into subscription (group_id, plan_code, status, source, starts_at, paddle_subscription_id) values ($1,'pro','active','paddle', now(), $2)`, [kid.group_id, `sub_${kid.id}`]);
    const r = await ca.closeAccount({ accountId: parent.id, cancelPlan: async (id) => { asked.push(id); if (!works) throw new Error("paddle is down"); } });
    assert.deepEqual([asked, r.plan], [[`sub_${kid.id}`], plan]);
  }
});

test("who can't close here: a child a parent set up, anyone in a school, a site admin", async () => {
  const kid = await newChild(await newParent());
  const s = await newSchool();
  const pupil = await newPupil(), staff = await newParent(), admin = await newParent();
  await pool.query(`update account set is_platform_admin = true where id = $1`, [admin.id]);
  for (const [a, role, status] of [[pupil, "pupil", "pending"], [staff, "teacher", "active"]]) {
    const p = await one(`insert into person (account_id, group_id) values ($1,$2) returning id`, [a.id, s.group_id]);
    await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,$3,$4)`, [p.id, s.id, role, status]);
  }
  for (const [a, why] of [[kid, /Ask them to close it/], [pupil, /Ask your school/], [staff, /Ask your school/], [admin, /site admin's account/]]) {
    const b = await browser(a.id);
    for (const r of [await b.get("/account/close"), await b.post("/account/close")]) {
      assert.equal(r.status, 403);
      assert.match(r.html, why);
    }
    assert.equal((await one(`select status from account where id = $1`, [a.id])).status, "active");
  }
});

test("a closed account a site admin switched back on is not deleted", async () => {
  const a = await newPupil();
  await ca.closeAccount({ accountId: a.id });
  await ca.setLoginStatus(pool, a.id, "active");
  await ca.setLoginStatus(pool, a.id, "suspended"); // off again later, for another reason
  await ca.runClosedAccounts({ now: new Date(Date.now() + 91 * DAY) });
  assert.ok(await one(`select 1 from account where id = $1`, [a.id]));
});

// --- no "Buy a plan" ----------------------------------------------------------------------------

test("a home account shows no 'Buy a plan', and its checkout address is gone", async () => {
  const parent = await newParent(), kid = await newChild(parent);
  const b = await browser(parent.id);
  const html = (await b.get(`/account/children/${kid.group_id}`)).html;
  assert.doesNotMatch(html, /Buy a plan|checkout/);
  assert.match(html, /Home accounts are free/);
  assert.match((await b.get("/account")).html, /Password and permission/);
  assert.equal((await b.post(`/account/children/${kid.group_id}/checkout`)).status, 404);
});
