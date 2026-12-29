// A child under 13 who signed up alone: closed, no address, no email, deleted
// after 30 days unless a parent asked (Leroy, Dec 29 2026; src/underthirteen.js).
// The page at the sign-in form is tried on a real Keycloak in
// scripts/release-test/closed-account.mjs. Made-up people only.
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
  on(id) { if (!kc.logins.has(id)) kc.logins.set(id, { enabled: true, email: "set", message: null, sessions: 1 }); return kc.logins.get(id); },
  step(name) { if (kc.failAt === name) throw new Error("keycloak is down"); },
  findUserByUsername: async () => null, findUserByEmail: async () => null, withoutAccountPages: async () => {},
  loginDetails: async () => { throw new Error("no keycloak in this test"); },
  async createUser() { const id = randomUUID(); kc.on(id); return id; },
  async deleteUser(id) { kc.logins.delete(id); },
  async setEnabled(id, enabled) { if (!enabled) kc.step("setEnabled"); kc.on(id).enabled = enabled; },
  async endUserSessions(id) { kc.step("endUserSessions"); kc.on(id).sessions = 0; },
  async setEmail(id, email) { kc.step("setEmail"); kc.on(id).email = email; },
  async setClosedUnderThirteen(id, askBy) { if (askBy) kc.step("setClosedUnderThirteen"); kc.on(id).message = askBy; },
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
const account = (id) => one(`select status, email, email_verified_at, closed_at, delete_after, close_reason, move_asked_at from account where id = $1`, [id]);
const close = (p, now) => tx((db) => u13.closeUnderThirteen(db, p.person_id, { kc, now }));
const sweep = (now) => runClosedAccounts({ now, deleteLogin: kc.deleteUser });

test("a site admin closes the account: no sign-in, no address, no email sent", async () => {
  const p = await pupil(), admin = await newAdmin(), w = await browser(admin.id);
  await createWebSession(pool, { cookie: () => {} }, { accountId: p.account_id });
  const me = `/admin/people/${p.person_id}`;
  assert.match((await w.get(me)).html, /Close: the pupil is under 13/);

  const ask = await w.post(`${me}/under-13/close`);
  assert.match(ask.html, /Close this account\?/);
  assert.equal((await account(p.account_id)).status, "active", "nothing yet");

  assert.equal((await w.post(`${me}/under-13/close`, { confirm: "yes" })).to, `${me}?done=under13_closed#alone`);
  const a = await account(p.account_id), day = u13.askBy().day;
  assert.deepEqual([a.status, a.email, a.email_verified_at, a.close_reason], ["suspended", null, null, "under_13"]);
  assert.equal(a.delete_after.toISOString(), new Date(Date.parse(day) + 86_400_000).toISOString(), "deleted once the last day is over");
  assert.deepEqual(kc.on(p.sub), { enabled: false, email: null, message: day, sessions: 0 });
  assert.equal((await one(`select count(*)::int as n from web_session where account_id = $1`, [p.account_id])).n, 0);
  assert.equal(mails.length, 0, "nobody is emailed");
  const feed = await one(`select change, reason from account_change where person_id = $1 order by id desc limit 1`, [p.person_id]);
  assert.deepEqual(feed, { change: "archived", reason: "login_suspended" }, "apps aren't told the child's age");
  const log = await pool.query(`select l::text as row from audit_log l where target_id = $1`, [p.person_id]);
  assert.ok(log.rowCount && !log.rows.some((r) => r.row.includes("@example.test")), "no address in the audit log");

  const page = await w.get(`${me}?done=under13_closed`);
  assert.match(page.html, /because the pupil is under 13\. A parent can ask for the work until \d+ \w+ \d{4}\./);
  assert.equal(page.html.match(/The account is closed and the email address is deleted/g).length, 1);
});

test("the last day is 30 days after closing, and the whole of it counts", () => {
  const r = u13.askBy(new Date("2026-12-29T23:30:00Z"));
  assert.equal(r.day, "2027-01-28");
  assert.equal(r.deleteAfter.toISOString(), "2027-01-29T00:00:00.000Z");
});

test("nobody asked: the account goes after the last day, not before", async () => {
  const p = await pupil();
  const r = await close(p);
  await sweep(new Date(r.delete_after.getTime() - 1000));
  assert.ok(await account(p.account_id));
  await sweep(new Date(r.delete_after.getTime() + 1000));
  assert.equal(await account(p.account_id), undefined);
  assert.equal(await one(`select id from "group" where id = $1`, [p.group_id]), undefined);
  assert.ok(!kc.logins.has(p.sub), "the login too");
  assert.equal((await one(`select change from account_change where person_id = $1 order by id desc limit 1`, [p.person_id])).change, "removed", "apps delete the work");
});

test("a parent asked: nothing is deleted until that is taken back", async () => {
  const p = await pupil(), w = await browser((await newAdmin()).id), me = `/admin/people/${p.person_id}`;
  const r = await close(p), late = new Date(r.delete_after.getTime() + 60 * 86_400_000);
  assert.equal((await w.post(`${me}/under-13/move-asked`)).to, `${me}?done=under13_move_asked#alone`);
  assert.match((await w.get(me)).html, /A parent asked for the work on .* so nothing is deleted/);
  await sweep(late);
  assert.ok(await account(p.account_id));
  await w.post(`${me}/under-13/move-not-asked`, { confirm: "yes" });
  await sweep(late);
  assert.equal(await account(p.account_id), undefined);
});

test("closed by mistake: only the person's page opens it again", async () => {
  const p = await pupil(), admin = await newAdmin(), w = await browser(admin.id);
  await close(p);
  await assert.rejects(adminOp("admin.account.change", { accountId: admin.id, params: { id: p.account_id }, body: { status: "active" } }), { code: "closed_under_13" });
  await w.post(`/admin/people/${p.person_id}/under-13/reopen`, { confirm: "yes" });
  const a = await account(p.account_id);
  assert.deepEqual([a.status, a.closed_at, a.delete_after, a.close_reason, a.email], ["active", null, null, null, null]);
  assert.deepEqual([kc.on(p.sub).enabled, kc.on(p.sub).message], [true, null]);
  await sweep(new Date(Date.now() + 400 * 86_400_000));
  assert.ok(await account(p.account_id));
});

test("if Keycloak fails at any step, nothing is closed", async () => {
  for (const step of ["setClosedUnderThirteen", "setEnabled", "endUserSessions", "setEmail"]) {
    const p = await pupil();
    kc.failAt = step;
    await assert.rejects(close(p), /keycloak is down/, step);
    kc.failAt = null;
    const a = await account(p.account_id);
    assert.deepEqual([a.status, a.email, a.close_reason], ["active", p.email, null], step);
    const l = kc.on(p.sub);
    assert.deepEqual([l.enabled, l.email, l.message], [true, "set", null], step);
  }
});

test("only accounts pupils made alone, once, and not while they have a place in a school", async () => {
  const p = await pupil();
  await close(p);
  await assert.rejects(close(p), { code: "already_closed" });
  const own = await pupil();
  await closeAccount({ accountId: own.account_id, kc, sendMail: async () => true });
  await assert.rejects(close(own), { code: "already_closed" });
  await assert.rejects(tx((db) => u13.setMoveAsked(db, own.person_id, true)), { code: "not_closed" });
  await assert.rejects(tx((db) => u13.reopenUnderThirteen(db, own.person_id, { kc })), { code: "not_closed" });

  const admin = await newAdmin();
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school','Made-up group','GB') returning id`)).id;
  const other = (await one(`insert into person (account_id, group_id, given_name) values ($1,$2,'Pat') returning id`, [admin.id, g])).id;
  await assert.rejects(tx((db) => u13.closeUnderThirteen(db, other, { kc })), { code: "not_signed_up_alone" });
  assert.doesNotMatch((await (await browser(admin.id)).get(`/admin/people/${other}`)).html, /Signed up alone/);

  const inSchool = await pupil();
  const s = (await one(`insert into school (group_id, name, country_code, short_code) values ($1,'Made-up school','GB',$2) returning id`, [g, `U13-${Date.now() % 1e6}`])).id;
  const there = (await one(`insert into person (account_id, group_id) values ($1,$2) returning id`, [inSchool.account_id, g])).id;
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'pupil','active')`, [there, s]);
  await assert.rejects(close(inSchool), { code: "in_a_school" });
});
