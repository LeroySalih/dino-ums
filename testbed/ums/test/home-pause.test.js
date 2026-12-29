// Pausing a child's home account while two adults disagree about the
// permission (Leroy, Dec 28 2026; src/homeaccounts.js, src/siteadmin.js).
// Made-up people only.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const ha = await import("../src/homeaccounts.js");
const ca = await import("../src/closeaccount.js");
const { web } = await import("../src/web.js");
const { siteAdmin } = await import("../src/siteadmin.js");
const { adminOp, _setAdminKeycloak } = await import("../src/admin.js");
const { currentVersions, recordAcceptance } = await import("../src/legal.js");
const { planRemoval } = await import("../src/removal.js");
const { planJobs, runJobs } = await import("../src/retentionjobs.js");
const { askParentForPassword } = await import("../src/pupilemail.js");
const { createWebSession } = await import("../src/websession.js");
const { _setSender } = await import("../src/mailer.js");
const inst = await import("../src/installation.js");

const before0 = inst.installation();
const DAY = 86_400_000;
const later = (days) => new Date(Date.now() + days * DAY);
let base, server, n = 0, mails = [];
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const uniq = (p) => `${p}_${++n}_${Date.now() % 1e6}`;

const kc = {
  off: new Set(), ended: [], down: false, failFor: null,
  loginDetails: async () => { throw new Error("no keycloak in this test"); },
  findUserByUsername: async () => null, findUserByEmail: async () => null,
  createUser: async () => randomUUID(), deleteUser: async () => {}, withoutAccountPages: async () => {},
  async setEnabled(id, on) {
    if (kc.down || (!on && kc.failFor === id)) throw new Error("keycloak is down");
    on ? kc.off.delete(id) : kc.off.add(id);
  },
  endUserSessions: async (id) => { kc.ended.push(id); },
};

before(async () => {
  await migrate({ log: () => {} });
  inst._setInstallation({ ...inst.readInstallation({ UMS_INSTALLATION: "uk", UMS_HOSTING_REGION: "GB", UMS_BACKUP_REGION: "GB" }), parentHomeAccounts: true });
  ha._setKeycloak(kc); ca._setKeycloak(kc); _setAdminKeycloak(kc);
  _setSender(async (m) => { mails.push(m); return true; });
  const app = express();
  app.use(web);
  app.use(siteAdmin);
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.message }));
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(() => { mails = []; kc.down = false; kc.failFor = null; });
after(async () => {
  ha._setKeycloak(null); ca._setKeycloak(null); _setAdminKeycloak(null); _setSender(null); inst._setInstallation(before0);
  server?.close(); await pool.end();
});

async function family() {
  const parent = await one(`insert into account (keycloak_sub, email, email_verified_at, display_name, parent_signed_up_at) values ($1,$2, now(), 'Pat Lee', now()) returning *`, [randomUUID(), `${uniq("pat")}@example.test`]);
  await tx((db) => recordAcceptance(db, { accountId: parent.id, versions: currentVersions(), context: "test" }));
  const c = await ha.createHomeChild({ parent, login: uniq("kid"), password: "purple-kite-42", relationship: "guardian", responsibility: ha.PERMISSION.version, versions: currentVersions() });
  const child = await one(`select a.*, p.id as person_id, p.group_id from account a join person p on p.account_id = a.id where a.id = $1`, [c.account_id]);
  mails = [];
  return { parent, child };
}
async function browser(accountId) {
  let cookie;
  const { csrf } = await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId });
  const go = async (path, init = {}) => {
    const r = await fetch(base + path, { redirect: "manual", ...init, headers: { cookie, ...init.headers } });
    return { status: r.status, to: r.headers.get("location"), html: (await r.text()).replaceAll("&#39;", "'") };
  };
  return { get: (p) => go(p), post: (p, form = {}) => go(p, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, ...form }) }) };
}
const newAdmin = () => one(`insert into account (keycloak_sub, email, is_platform_admin) values ($1,$2,true) returning *`, [randomUUID(), `${uniq("adm")}@example.test`]);
const pause = (child) => tx((db) => ha.pauseHomeChild(db, child.person_id));
const restart = (child) => tx((db) => ha.restartHomeChild(db, child.person_id));
const statusOf = async (child) => (await one(`select status from account where id = $1`, [child.id]))?.status ?? "gone";
const lastChange = (child) => one(`select change, reason from account_change where person_id = $1 order by id desc limit 1`, [child.person_id]);

test("a site admin pauses and restarts the account on the person's page, after a check page", async () => {
  const { child } = await family();
  const admin = await newAdmin();
  const b = await browser(admin.id);
  const me = `/admin/people/${child.person_id}`;
  await createWebSession(pool, { cookie: () => {} }, { accountId: child.id });
  assert.match((await b.get(me)).html, /Pause the account/);

  const ask = await b.post(`${me}/pause`);
  assert.match(ask.html, /Pause this account\?/);
  assert.match(ask.html, /Nothing is deleted while it is paused, even if the parent ends their permission\./);
  assert.equal(await statusOf(child), "active", "nothing yet");

  assert.equal((await b.post(`${me}/pause`, { confirm: "yes" })).to, `${me}?done=paused#home`);
  assert.equal(await statusOf(child), "suspended");
  assert.ok(kc.off.has(child.keycloak_sub) && kc.ended.includes(child.keycloak_sub), "signed out everywhere, and no sign-in");
  assert.equal((await one(`select count(*)::int n from web_session where account_id = $1`, [child.id])).n, 0);
  assert.deepEqual(await lastChange(child), { change: "archived", reason: "home_paused" }, "apps are told why, so they keep the work");
  assert.equal(mails.length, 0, "nobody is emailed");
  const log = await one(`select actor_account_id, target_id, outcome from audit_log where action = 'admin.home.pause' order by id desc limit 1`);
  assert.deepEqual(log, { actor_account_id: admin.id, target_id: child.person_id, outcome: "ok" });

  const page = await b.get(`${me}?done=paused`);
  assert.match(page.html, /Paused since/);
  assert.match(page.html, /Restart the account/);
  assert.doesNotMatch(page.html, /Pause the account/);
  assert.equal((await b.post(`${me}/pause`, { confirm: "yes" })).status, 409, "not twice");
  await assert.rejects(adminOp("admin.account.change", { accountId: admin.id, params: { id: child.id }, body: { status: "active" } }), { code: "home_paused" },
    "the login can't be switched on another way");

  assert.match((await b.post(`${me}/restart`)).html, /The child can sign in again/);
  assert.equal((await b.post(`${me}/restart`, { confirm: "yes" })).to, `${me}?done=restarted#home`);
  assert.equal(await statusOf(child), "active");
  assert.equal(kc.off.has(child.keycloak_sub), false);
  assert.deepEqual(await lastChange(child), { change: "restored", reason: "login_active" });
  assert.equal((await b.post(`${me}/restart`, { confirm: "yes" })).status, 409);
});

test("only for a child's home account, and only a site admin", async () => {
  const { parent, child } = await family();
  const parentPerson = await one(`select id from person where account_id = $1`, [parent.id]);
  const b = await browser((await newAdmin()).id);
  assert.doesNotMatch((await b.get(`/admin/people/${parentPerson.id}`)).html, /Pause the account/);
  assert.equal((await b.post(`/admin/people/${parentPerson.id}/pause`, { confirm: "yes" })).status, 404);
  const p = await browser(parent.id);
  assert.equal((await p.post(`/admin/people/${child.person_id}/pause`, { confirm: "yes" })).status, 403);
  assert.equal(await statusOf(child), "active");
});

test("if Keycloak can't be reached, nothing is paused", async () => {
  const { child } = await family();
  kc.down = true;
  await assert.rejects(pause(child), /keycloak is down/);
  assert.equal(await statusOf(child), "active");
  assert.equal((await one(`select home_paused_at from "group" where id = $1`, [child.group_id])).home_paused_at, null);
});

test("the parent sees the pause, can still end their permission, and nothing is deleted until the restart", async () => {
  const { parent, child } = await family();
  await pause(child);
  const b = await browser(parent.id);
  const mine = `/account/children/${child.group_id}`;
  const page = await b.get(mine);
  assert.match(page.html, /This account is paused\. Your child can't sign in, and nothing is deleted while it is paused\./);
  assert.doesNotMatch(page.html, /Set the password/);
  assert.equal((await b.post(`${mine}/password`, { password: "new-pass-123", password2: "new-pass-123" })).status, 404);
  assert.deepEqual(await askParentForPassword(pool, { username: child.username, sendMail: async () => true }), { sent: false });

  assert.match((await b.get(`${mine}/end`)).html, /but not while the account is paused/);
  assert.equal((await b.post(`${mine}/end`)).to, "/account?done=home_ended_paused");
  assert.match(mails.at(-1).text, /The account is paused, so we don't delete anything until the pause ends/);
  assert.match((await b.get("/account?done=home_ended_paused")).html, /The account is paused, so nothing is deleted yet/);

  await ha.runEndedHomes({ now: later(200) });
  assert.equal(await statusOf(child), "suspended", "still there long after the 90 days");

  const admin = await browser((await newAdmin()).id);
  assert.match((await admin.post(`/admin/people/${child.person_id}/restart`)).html, /The parent ended their permission, so the child still can't sign in/);
  assert.equal((await admin.post(`/admin/people/${child.person_id}/restart`, { confirm: "yes" })).to, `/admin/people/${child.person_id}?done=restarted_ended#home`);
  assert.equal(await statusOf(child), "suspended");
  assert.ok(kc.off.has(child.keycloak_sub), "no sign-in without a parent's permission");
  await ha.runEndedHomes({ now: later(89) });
  assert.equal(await statusOf(child), "suspended", "not before its date");
  await ha.runEndedHomes({ now: later(91) });
  assert.equal(await statusOf(child), "gone");
});

test("a pause after the parent ended their permission stops the deletion too", async () => {
  const { parent, child } = await family();
  await ha.endHomeChild({ parentAccountId: parent.id, groupId: child.group_id });
  await pause(child);
  assert.deepEqual(await lastChange(child), { change: "archived", reason: "home_paused" });
  await ha.runEndedHomes({ now: later(200) });
  assert.equal(await statusOf(child), "suspended");
});

test("no other job or page deletes a paused account: a lapsed plan, two years unused, delete everywhere", async () => {
  const { parent, child } = await family();
  const parentPerson = await one(`select id from person where account_id = $1`, [parent.id]);
  await pool.query(`insert into subscription (group_id, plan_code, status, source, starts_at, ends_at) values ($1,'free','expired','paddle', now() - interval '1 year', now() - interval '200 days')`, [child.group_id]);
  const lapsed = async () => (await ha.planHomeLapses(pool)).some((x) => x.group_id === child.group_id);
  assert.equal(await lapsed(), true);
  await pool.query(`insert into inactive_account_flag (account_id, flagged_at, last_seen_at, delete_after) values ($1, now() + interval '1 minute', now() - interval '3 years', now() - interval '1 day')`, [child.id]);
  await pause(child);
  assert.equal(await lapsed(), false);
  for (const id of [child.person_id, parentPerson.id]) {
    assert.match((await tx((db) => planRemoval(db, id))).blockers.join(" "), /This home account is paused/);
  }
  assert.ok((await tx((db) => planJobs(db)))._inactiveDue.includes(child.id));
  await runJobs({ tx, mode: "delete", deleteLogin: async () => {}, mail: async () => true });
  assert.equal(await statusOf(child), "suspended");

  await restart(child);
  assert.equal(await lapsed(), true);
  assert.equal((await tx((db) => planJobs(db)))._inactiveDue.includes(child.id), false, "the time paused doesn't count as unused");
});

test("the parent closes their own account: the paused child's account stays until the restart, and so does the parent's", async () => {
  const { parent, child } = await family();
  await pause(child);
  const b = await browser(parent.id);
  assert.match((await b.get("/account/close")).html, /nothing while a child's account is paused/);

  // Keycloak fails half way: the paused child's sign-in must not come back on.
  kc.failFor = parent.keycloak_sub;
  await assert.rejects(ca.closeAccount({ accountId: parent.id }), /keycloak is down/);
  assert.ok(kc.off.has(child.keycloak_sub));
  assert.equal(kc.off.has(parent.keycloak_sub), false);
  kc.failFor = null;

  assert.match((await b.post("/account/close")).html, /or later if a child's account is still paused then/);
  assert.match(mails.at(-1).text, /or later if a child's account is still paused then/);
  await ha.runEndedHomes({ now: later(200) });
  await ca.runClosedAccounts({ now: later(200) });
  assert.equal(await statusOf(child), "suspended");
  assert.equal(await statusOf(parent), "suspended");
  await restart(child);
  await ha.runEndedHomes({ now: later(200) });
  await ca.runClosedAccounts({ now: later(200) });
  assert.equal(await statusOf(child), "gone");
  assert.equal(await statusOf(parent), "gone");
});
