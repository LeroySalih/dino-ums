// GDPR day 1 (Leroy, Dec 20 2026): per-installation switches for the rules
// that clash between countries (src/installation.js), no birth year or month
// anywhere in UMS (migration 025), and new schools start with the pupil data
// access rules on (migration 026).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { web } = await import("../src/web.js");
const { siteAdmin } = await import("../src/siteadmin.js");
const { admin, adminOp, _setAdminKeycloak } = await import("../src/admin.js");
const { createWebSession } = await import("../src/websession.js");
const inst = await import("../src/installation.js");

let base, server, n = 0;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];

before(async () => {
  await migrate({ log: () => {} });
  _setAdminKeycloak({ loginDetails: async () => { throw new Error("no keycloak in this test"); } });
  const app = express();
  app.use(express.json());
  app.use(web);
  app.use(siteAdmin);
  app.use("/v1/admin", admin);
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.code ?? "internal", message: err.message }));
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { _setAdminKeycloak(null); server?.close(); await pool.end(); });

const siteAdminAccount = () => one(`insert into account (keycloak_sub, email, is_platform_admin) values ($1,$2,true) returning *`,
  [randomUUID(), `in${++n}-${Date.now()}@example.test`]);

// --- the switches ----------------------------------------------------------------

test("no settings = the Saudi preset, which is what UMS did before the switches", () => {
  const s = inst.readInstallation({});
  assert.equal(s.name, "sa");
  assert.equal(s.selfSignup, false);
  assert.equal(s.minSignupAge, 13);
  assert.equal(s.parentHomeAccounts, false);
  assert.equal(s.schoolPickList, false);
  assert.equal(s.adminConnector, true);
  assert.equal(s.regionChecks, false);
  assert.equal(s.dataRegion, "SA");
  assert.deepEqual(inst.regionProblems(s), []);
});

test("the UK preset turns the region checks on and the admin connector off, and nobody signs up at home yet", () => {
  const s = inst.readInstallation({ UMS_INSTALLATION: "uk", UMS_HOSTING_REGION: "gb", UMS_BACKUP_REGION: "GB" });
  assert.equal(s.selfSignup, false);
  assert.equal(s.minSignupAge, 13);
  assert.equal(s.parentHomeAccounts, false);
  assert.equal(s.schoolPickList, false);
  assert.equal(s.adminConnector, false);
  assert.equal(s.regionChecks, true);
  assert.equal(s.dataRegion, "GB");
  assert.deepEqual(inst.regionProblems(s), []);
});

test("each switch can be set on its own, over the preset", () => {
  const s = inst.readInstallation({ UMS_INSTALLATION: "sa", UMS_ADMIN_CONNECTOR: "off" });
  assert.equal(s.adminConnector, false);
  const uk = inst.readInstallation({ UMS_INSTALLATION: "uk", UMS_ADMIN_CONNECTOR: "on", UMS_REGION_CHECKS: "off" });
  assert.equal(uk.adminConnector, true);
  assert.equal(uk.regionChecks, false);
});

test("the environment can't switch on sign-up at home, in any country", () => {
  for (const UMS_INSTALLATION of ["sa", "uk"]) {
    const s = inst.readInstallation({ UMS_INSTALLATION, UMS_SELF_SIGNUP: "on", UMS_SELF_SIGNUP_MIN_AGE: "16", UMS_PARENT_HOME_ACCOUNTS: "on", UMS_SCHOOL_PICK_LIST: "on" });
    assert.deepEqual([s.selfSignup, s.minSignupAge, s.parentHomeAccounts, s.schoolPickList], [false, 13, false, false]);
  }
});

test("a setting it can't read stops UMS instead of falling back", () => {
  assert.throws(() => inst.readInstallation({ UMS_INSTALLATION: "fr" }), /UMS_INSTALLATION/);
  assert.throws(() => inst.readInstallation({ UMS_ADMIN_CONNECTOR: "maybe" }), /UMS_ADMIN_CONNECTOR must be on or off/);
  assert.throws(() => inst.readInstallation({ UMS_DATA_REGION: "United Kingdom" }), /two-letter/);
});

test("region checks: hosting and backups must both be declared in the data region", () => {
  const p = inst.regionProblems(inst.readInstallation({ UMS_INSTALLATION: "uk" }));
  assert.equal(p.length, 2);
  assert.match(p[0], /UMS_HOSTING_REGION is not set/);
  assert.match(p[1], /UMS_BACKUP_REGION is not set/);
  const q = inst.regionProblems(inst.readInstallation({ UMS_INSTALLATION: "uk", UMS_HOSTING_REGION: "GB", UMS_BACKUP_REGION: "SA" }));
  assert.deepEqual(q, ["UMS_BACKUP_REGION is SA, but backups must stay in GB"]);
  // Off (the Saudi default): nothing is checked.
  assert.deepEqual(inst.regionProblems(inst.readInstallation({ UMS_HOSTING_REGION: "US" })), []);
});

test("apps see only the switches, not where the servers are", () => {
  const v = inst.publicView(inst.readInstallation({ UMS_INSTALLATION: "uk", UMS_HOSTING_REGION: "GB", UMS_BACKUP_REGION: "GB" }));
  assert.deepEqual(v, { installation: "uk", country: "GB", show_monitoring_notice: true, flows: { guest: false, pupil: false, pupil_parent: false, teacher: false, school: false, teacher_no_school: false }, self_signup: { enabled: false, min_age: 13 }, parent_home_accounts: false, school_pick_list: false,
    teacher_no_school: { enabled: false, max_classes: 10, max_pupils: 40, unused_delete_days: 90 } });
});

// --- the admin connector switch ----------------------------------------------------

test("with the admin connector off, /v1/admin refuses every call before reading the token", async () => {
  const was = inst._setInstallation({ UMS_ADMIN_CONNECTOR: "off" });
  try {
    for (const path of ["/v1/admin/overview", "/v1/admin/schools"]) {
      const r = await fetch(base + path, { headers: { authorization: "Bearer not-even-a-token" } });
      assert.equal(r.status, 403);
      assert.equal((await r.json()).error, "admin_connector_off");
    }
  } finally { inst._setInstallation(was); }
  // On (the Saudi default): the token is checked as before.
  const r = await fetch(`${base}/v1/admin/overview`, { headers: { authorization: "Bearer not-even-a-token" } });
  assert.equal(r.status, 401);
});

/** A signed-in site admin's browser: get and post, with the form's csrf. */
async function browser(account) {
  let cookie;
  await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId: account.id });
  const get = async (path) => { const r = await fetch(base + path, { headers: { cookie }, redirect: "manual" }); return { status: r.status, html: await r.text() }; };
  const csrf = /name="csrf" value="([^"]+)"/.exec((await get("/admin/apps")).html)?.[1];
  const post = async (path, fields, { token = csrf } = {}) => {
    const r = await fetch(base + path, { method: "POST", redirect: "manual", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: token, ...fields }) });
    return { status: r.status, location: r.headers.get("location"), html: await r.text() };
  };
  return { get, post };
}
const UK = { UMS_INSTALLATION: "uk", UMS_HOSTING_REGION: "GB", UMS_BACKUP_REGION: "GB" };
/** Runs fn with these server settings and nothing saved on the page, before and after. */
async function withServerSettings(env, fn) {
  await pool.query(`delete from installation_settings`);
  const was = inst._setInstallation(env);
  try { await fn(); } finally { await pool.query(`delete from installation_settings`); inst._setInstallation(was); }
}
const row = () => one(`select * from installation_settings`);

test("the Installation page uses the standard names, and the server-only switches have no field", () => withServerSettings(UK, async () => {
  const { get } = await browser(await siteAdminAccount());
  const { status, html } = await get("/admin/installation");
  assert.equal(status, 200);
  assert.match(html, /United Kingdom \(uk\)/);
  for (const name of ["Guest", "Pupil", "Pupil \\+ Parent", "Teacher", "School"]) assert.match(html, new RegExp(`>${name}<`));
  for (const field of ["guest", "self_signup", "parent_home_accounts", "teacher", "school"]) assert.match(html, new RegExp(`name="${field}" value="yes" aria`), `${field} is there, unticked`);
  assert.match(html, /<option value="13" selected>/);
  assert.match(html, /Nobody has saved this page yet/);
  assert.match(html, /<td>Admin connector \(Claude\) on this data<\/td><td>Off<\/td>/);
  assert.match(html, /data region GB, hosting GB, backups GB/);
  assert.match(html, /href="\/admin\/installation"[^>]*aria-current="page"/);
  assert.doesNotMatch(html, /name="[^"]*(connector|region)/);
}));

test("sign-up at home is off until the page is saved; after that the page decides, also after a restart", () => withServerSettings(UK, async () => {
  await inst.loadInstallation(pool);
  assert.equal(inst.installation().parentHomeAccounts, false, "nothing saved: off");
  assert.equal(await row(), undefined, "starting up copies nothing");

  const { get, post } = await browser(await siteAdminAccount());
  const want = { self_signup: "yes", self_signup_min_age: "14" }; // pick-list and Pupil + Parent unticked
  const ask = await post("/admin/installation", want);
  assert.equal(ask.status, 200);
  assert.match(ask.html, /Pupil goes on: anyone who says they are 14 or over/);
  assert.equal(inst.installation().selfSignup, false, "nothing changes before the yes");
  assert.equal(await row(), undefined);

  const done = await post("/admin/installation", { ...want, confirm: "yes" });
  assert.equal(done.status, 303);
  assert.equal(done.location, "/admin/installation?done=saved");
  const now = inst.installation();
  assert.deepEqual([now.selfSignup, now.minSignupAge, now.parentHomeAccounts, now.schoolPickList], [true, 14, false, false]);
  assert.deepEqual([now.name, now.adminConnector, now.regionChecks, now.dataRegion], ["uk", false, true, "GB"], "the rest still come from the server");
  assert.match((await get("/admin/installation")).html, /Last saved on this page/);

  // A restart with the .env lines saying otherwise: the page still wins.
  inst._setInstallation({ ...UK, UMS_PARENT_HOME_ACCOUNTS: "on", UMS_SELF_SIGNUP: "off", UMS_ADMIN_CONNECTOR: "on" });
  await inst.loadInstallation(pool);
  assert.equal(inst.installation().parentHomeAccounts, false);
  assert.equal(inst.installation().selfSignup, true);
  assert.equal(inst.installation().adminConnector, true, "the connector is never taken from the page");
}));

test("the check page says what each change does, and that existing accounts still work", () => withServerSettings({ ...inst.readInstallation(UK), selfSignup: true, parentHomeAccounts: true, teacher: true }, async () => {
  const { post } = await browser(await siteAdminAccount());
  const r = await post("/admin/installation", { self_signup_min_age: "13", parent_home_accounts: "yes", school: "yes" });
  assert.match(r.html, /Pupil goes off/);
  assert.match(r.html, /Teacher goes off: class links, class codes and new pupil cards stop working/);
  assert.match(r.html, /School goes on/);
  assert.match(r.html, /already have an account can still sign in/);
  assert.doesNotMatch(r.html, /Pupil \+ Parent goes|Guest goes/);
}));

test("a save is audited with before and after, and flagged", () => withServerSettings({}, async () => {
  const acc = await siteAdminAccount();
  const { post } = await browser(acc);
  await post("/admin/installation", { self_signup: "yes", self_signup_min_age: "13", confirm: "yes" });
  const a = await one(`select * from audit_log where actor_account_id = $1 and action = 'admin.installation.update'`, [acc.id]);
  assert.equal(a.outcome, "ok");
  assert.equal(a.flag, "warn");
  assert.equal(a.before.selfSignup, false);
  assert.equal(a.after.selfSignup, true);
}));

test("bad ages, forms without the token and people who aren't site admins change nothing", () => withServerSettings({}, async () => {
  const { post } = await browser(await siteAdminAccount());
  for (const age of ["12", "19", "13.5", "", "x"]) assert.equal((await post("/admin/installation", { self_signup_min_age: age, confirm: "yes" })).status, 400);
  assert.equal((await post("/admin/installation", { self_signup: "yes", self_signup_min_age: "13", confirm: "yes" }, { token: "wrong" })).status, 403);
  const plain = await one(`insert into account (keycloak_sub, email) values ($1,$2) returning *`, [randomUUID(), `in${++n}-${Date.now()}@example.test`]);
  assert.equal((await (await browser(plain)).post("/admin/installation", { self_signup: "yes", self_signup_min_age: "13", confirm: "yes" }, { token: "x" })).status, 403);
  await assert.rejects(adminOp("admin.installation.update", { accountId: plain.id, body: { guest: true, selfSignup: true, minSignupAge: 13, parentHomeAccounts: true, schoolPickList: true, teacher: true, school: true } }), /site admin/);
  assert.equal(await row(), undefined);
  assert.equal(inst.installation().selfSignup, false);
}));

test("an app can be ticked for accounts made at home when only Pupil + Parent is on", () => withServerSettings({ ...inst.readInstallation({}), parentHomeAccounts: true }, async () => {
  const acc = await siteAdminAccount();
  const code = `home-${Date.now() % 1000000}`;
  await adminOp("admin.app.create", { accountId: acc.id, body: { code, name: "Home app" } });
  assert.match((await (await browser(acc)).get("/admin/apps")).html, /Takes accounts made at home/);
  const r = await adminOp("admin.app.update", { accountId: acc.id, params: { code }, body: { self_signup: true } });
  assert.equal(r.app.self_signup, true);
}));

// --- minimum data: no birth year or month -------------------------------------------

test("UMS has no birth year, month or date of birth column anywhere", async () => {
  const cols = (await pool.query(
    `select table_name, column_name from information_schema.columns
      where table_schema = 'public' and (column_name ilike '%birth%' or column_name ilike '%dob%')`)).rows;
  assert.deepEqual(cols, []);
});

// --- access rules on by default -------------------------------------------------------

test("a school made by site admin starts with its pupil data rules on", async () => {
  const acc = await siteAdminAccount();
  const s = await adminOp("admin.school.create", { accountId: acc.id, body: { name: `On School ${++n}`, short_code: `on-${n}-${Date.now() % 100000}`, country_code: "SA" } });
  const id = s.school?.id ?? s.id;
  assert.equal((await one(`select access_rules from school where id = $1`, [id])).access_rules, "on");
});
