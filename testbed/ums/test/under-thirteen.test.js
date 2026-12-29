// A child under 13 who signed up alone: suspended, everything kept, deleted
// after 90 days unless a site admin unsuspends it (Leroy, Dec 29 2026; src/underthirteen.js).
// The page at the sign-in form is tried on a real Keycloak in
// scripts/release-test/suspended-account.mjs. Made-up people only.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const u13 = await import("../src/underthirteen.js");
const { runClosedAccounts, closeAccount } = await import("../src/closeaccount.js");
const ss = await import("../src/selfsignup.js");
const { siteAdmin } = await import("../src/siteadmin.js");
const { adminOp, _setAdminKeycloak } = await import("../src/admin.js");
const { currentVersions } = await import("../src/legal.js");
const { planJobs } = await import("../src/retentionjobs.js");
const { createWebSession } = await import("../src/websession.js");
const { _setSender } = await import("../src/mailer.js");
const inst = await import("../src/installation.js");

const before0 = inst.installation();
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
let base, server, n = 0, mails = [];
const uniq = (p) => `${p}_${++n}_${Date.now() % 1e6}`;

/** Remembers what each login looks like in Keycloak. `failAt` names the call that fails. */
const kc = {
  logins: new Map(), failAt: null,
  on(id) { if (!kc.logins.has(id)) kc.logins.set(id, { enabled: true, message: false, sessions: 1 }); return kc.logins.get(id); },
  step(name) { if (kc.failAt === name) throw new Error("keycloak is down"); },
  findUserByUsername: async () => null, findUserByEmail: async () => null, withoutAccountPages: async () => {},
  loginDetails: async () => { throw new Error("no keycloak in this test"); },
  async createUser() { const id = randomUUID(); kc.on(id); return id; },
  async deleteUser(id) { kc.logins.delete(id); },
  async setEnabled(id, enabled) { if (!enabled) kc.step("setEnabled"); kc.on(id).enabled = enabled; },
  async endUserSessions(id) { kc.step("endUserSessions"); kc.on(id).sessions = 0; },
  async setSuspendedUnderThirteen(id, on) { if (on) kc.step("setSuspendedUnderThirteen"); kc.on(id).message = on; },
};

before(async () => {
  await migrate({ log: () => {} });
  inst._setInstallation({ ...inst.readInstallation({ UMS_INSTALLATION: "uk", UMS_HOSTING_REGION: "GB", UMS_BACKUP_REGION: "GB" }), selfSignup: true });
  _setAdminKeycloak(kc);
  _setSender(async (m) => { mails.push(m); return true; });
  const app = express();
  app.use(siteAdmin);
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.message }));
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(() => { mails = []; kc.failAt = null; });
after(async () => { _setAdminKeycloak(null); _setSender(null); inst._setInstallation(before0); server?.close(); await pool.end(); });

async function pupil() {
  const login = uniq("kid");
  const p = await ss.createSelfSignedUpPupil({ email: `${login}@example.test`, login, password: "purple-kite-42", legalVersions: currentVersions(), kc });
  const a = await one(`select keycloak_sub from account where id = $1`, [p.account_id]);
  return { ...p, email: `${login}@example.test`, sub: a.keycloak_sub };
}
const newAdmin = () => one(`insert into account (keycloak_sub, email, is_platform_admin) values ($1,$2,true) returning *`, [randomUUID(), `${uniq("adm")}@example.test`]);
async function browser(accountId) {
  let cookie;
  const { csrf } = await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId });
  const go = async (path, init = {}) => {
    const r = await fetch(base + path, { redirect: "manual", ...init, headers: { cookie, ...init.headers } });
    return { status: r.status, to: r.headers.get("location"), html: (await r.text()).replaceAll("&#39;", "'").replaceAll("&quot;", '"') };
  };
  return { get: (p) => go(p), post: (p, form = {}) => go(p, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, ...form }) }) };
}
const account = (id) => one(`select status, email, email_verified_at, closed_at, delete_after, under_13_suspended_at from account where id = $1`, [id]);
const suspend = (p, now) => tx((db) => u13.suspendUnderThirteen(db, p.person_id, { kc, now }));
const unsuspend = (p) => tx((db) => u13.unsuspendUnderThirteen(db, p.person_id, { kc }));
const sweep = (now) => runClosedAccounts({ now, deleteLogin: kc.deleteUser });
const lastChange = (p) => one(`select change, reason from account_change where person_id = $1 order by id desc limit 1`, [p.person_id]);
const DAY = 86_400_000;

test("a site admin suspends the account: no sign-in, the address and the work kept, no email sent", async () => {
  const p = await pupil(), admin = await newAdmin(), w = await browser(admin.id);
  const was = await account(p.account_id);
  await createWebSession(pool, { cookie: () => {} }, { accountId: p.account_id });
  const me = `/admin/people/${p.person_id}`;
  assert.match((await w.get(me)).html, /Suspend: the pupil is under 13/);
  const ask = await w.post(`${me}/under-13/suspend`);
  assert.match(ask.html, /Suspend this account\?/);
  assert.match(ask.html, /kept for 90 days/);
  assert.equal((await account(p.account_id)).status, "active", "nothing yet");

  assert.equal((await w.post(`${me}/under-13/suspend`, { confirm: "yes" })).to, `${me}?done=under13_suspended#alone`);
  const a = await account(p.account_id);
  assert.deepEqual([a.status, a.email, a.email_verified_at], ["suspended", p.email, was.email_verified_at]);
  assert.equal(a.delete_after - a.under_13_suspended_at, 90 * DAY);
  assert.deepEqual(kc.on(p.sub), { enabled: false, message: true, sessions: 0 });
  assert.equal((await one(`select count(*)::int as n from web_session where account_id = $1`, [p.account_id])).n, 0);
  assert.equal(mails.length, 0, "nobody is emailed");
  assert.deepEqual(await lastChange(p), { change: "archived", reason: "home_paused" }, "apps keep the work, and aren't told the child's age");
  const log = await pool.query(`select l::text as row from audit_log l where target_id = $1`, [p.person_id]);
  assert.ok(log.rowCount && !log.rows.some((r) => r.row.includes("@example.test")), "no address in the audit log");

  const page = await w.get(`${me}?done=under13_suspended`);
  assert.match(page.html, /because the pupil is under 13\. They can't sign in\. If nobody unsuspends the account, it and the work are deleted on \d+ \w+ \d{4}\./);
  assert.equal(page.html.match(/The account is suspended\. The child sees why/g).length, 1);
  assert.match(page.html, /Unsuspend the account/);
});

test("if nobody unsuspends it, the account goes after 90 days, not before", async () => {
  const p = await pupil();
  const r = await suspend(p);
  const due = async (now) => (await planJobs(pool, now)).jobs.find((j) => j.key === "home_closed").due; // on the Retention page
  await sweep(new Date(r.delete_after.getTime() - 1000));
  assert.ok(await account(p.account_id));
  assert.ok(await due(new Date(r.delete_after.getTime() + 1000)) > await due(new Date(r.delete_after.getTime() - 1000)));
  await sweep(new Date(r.delete_after.getTime() + 1000));
  assert.equal(await account(p.account_id), undefined);
  assert.equal(await one(`select id from "group" where id = $1`, [p.group_id]), undefined);
  assert.ok(!kc.logins.has(p.sub), "the login too");
  assert.equal((await lastChange(p)).change, "removed", "apps delete the work");
});

test("unsuspended: as before, never deleted, and only from the person's page", async () => {
  const p = await pupil(), admin = await newAdmin(), w = await browser(admin.id);
  const was = await account(p.account_id);
  await suspend(p, new Date(Date.now() - 89 * DAY));
  await sweep(new Date());
  await assert.rejects(adminOp("admin.account.change", { accountId: admin.id, params: { id: p.account_id }, body: { status: "active" } }), { code: "suspended_under_13" });
  await w.post(`/admin/people/${p.person_id}/under-13/unsuspend`, { confirm: "yes" });
  assert.deepEqual(await account(p.account_id), was);
  assert.deepEqual([kc.on(p.sub).enabled, kc.on(p.sub).message], [true, false]);
  assert.equal((await lastChange(p)).change, "restored");
  await sweep(new Date(Date.now() + 400 * DAY));
  assert.ok(await account(p.account_id));
  await suspend(p); // and it can be suspended again
  assert.equal((await account(p.account_id)).status, "suspended");
});

test("an earlier flag for not signing in for 2 years doesn't delete it sooner", async () => {
  const p = await pupil();
  await pool.query(`insert into inactive_account_flag (account_id, flagged_at, last_seen_at, delete_after) values ($1, now(), now(), now() + interval '1 day')`, [p.account_id]);
  await suspend(p);
  assert.equal(await one(`select 1 from inactive_account_flag where account_id = $1`, [p.account_id]), undefined);
});

test("if Keycloak fails at any step, nothing is suspended", async () => {
  for (const step of ["setSuspendedUnderThirteen", "setEnabled", "endUserSessions"]) {
    const p = await pupil(), was = await account(p.account_id);
    kc.failAt = step;
    await assert.rejects(suspend(p), /keycloak is down/, step);
    kc.failAt = null;
    assert.deepEqual(await account(p.account_id), was, step);
    assert.deepEqual([kc.on(p.sub).enabled, kc.on(p.sub).message], [true, false], step);
  }
});

test("only accounts pupils made alone, once, and not while they have a place in a school", async () => {
  const p = await pupil();
  await suspend(p);
  await assert.rejects(suspend(p), { code: "already_suspended" });
  const own = await pupil();
  await closeAccount({ accountId: own.account_id, kc, sendMail: async () => true });
  await assert.rejects(suspend(own), { code: "already_closed" });
  await assert.rejects(unsuspend(own), { code: "not_suspended" });

  const admin = await newAdmin();
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school','Made-up group','GB') returning id`)).id;
  const other = (await one(`insert into person (account_id, group_id, given_name) values ($1,$2,'Pat') returning id`, [admin.id, g])).id;
  await assert.rejects(tx((db) => u13.suspendUnderThirteen(db, other, { kc })), { code: "not_signed_up_alone" });
  assert.doesNotMatch((await (await browser(admin.id)).get(`/admin/people/${other}`)).html, /Signed up alone/);

  const inSchool = await pupil();
  const s = (await one(`insert into school (group_id, name, country_code, short_code) values ($1,'Made-up school','GB',$2) returning id`, [g, `U13-${Date.now() % 1e6}`])).id;
  const there = (await one(`insert into person (account_id, group_id) values ($1,$2) returning id`, [inSchool.account_id, g])).id;
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'pupil','active')`, [there, s]);
  await assert.rejects(suspend(inSchool), { code: "in_a_school" });
});
