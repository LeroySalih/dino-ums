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
const { owner } = await import("./logins.js");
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

/** An app of this test's own, approved unless told not to be. */
async function newApp(name, { approved = true, mode = "school_agreement" } = {}) {
  const code = `sf${Date.now().toString(36)}${++n}`;
  await pool.query(`insert into app (code, name, keycloak_client_id, approved, data_mode, purpose, data_used) values ($1,$2,$1,$3,$4,'p','d')`, [code, `${name} ${code}`, approved, mode]);
  return { code, name: `${name} ${code}` };
}
const PAGE = "/admin/sign-in-flows";
const flowsOf = (code) => inst.appFlows(pool, code);

test("Sign In Flows is a matrix: a row for each flow, a column for all apps and one for each app, all off to start", () => withServerSettings(UK, async () => {
  const a = await newApp("Sums"), guestOnly = await newApp("Drawing", { mode: "no_personal_data" }), un = await newApp("New", { approved: false });
  const { get } = await browser(await siteAdminAccount());
  const { status, html } = await get(PAGE);
  assert.equal(status, 200);
  assert.match(html, /href="\/admin\/sign-in-flows"[^>]*aria-current="page"/);
  assert.match(html, /Nobody has saved this page yet/);
  assert.match(html, /<th scope="col" class="sf-all">All apps<\/th>/);
  assert.deepEqual([...html.matchAll(/<th scope="row">([^<]+)</g)].map((m) => m[1]),
    ["Guest", "Pupil", "Pupil + Parent", "Teacher (joining a school&#39;s class)", "School", "Teacher without a school"]);
  for (const f of ["guest", "pupil", "pupil_parent", "teacher", "school", "teacher_no_school"]) {
    assert.match(html, new RegExp(`name="all:${f}" value="yes" aria`), `${f} for all apps is there, unticked`);
    assert.match(html, new RegExp(`name="app:${a.code}:${f}" value="yes" aria`), `${f} for the app is there, unticked`);
  }
  assert.ok(html.includes(`name="app:${guestOnly.code}:guest"`));
  assert.ok(!html.includes(`name="app:${guestOnly.code}:school"`), "an app that signs nobody in has only Guest");
  assert.match(html, new RegExp(`${un.name}<br><span class="adm-badge is-warn">Not approved`));
  assert.match(html, /<option value="13" selected>/);
}));

test("the Installation page only points there; the server-only switches have no field", () => withServerSettings(UK, async () => {
  const { get, post } = await browser(await siteAdminAccount());
  const { html } = await get("/admin/installation");
  assert.match(html, /United Kingdom \(uk\)/);
  assert.match(html, /<a href="\/admin\/sign-in-flows">Sign In Flows<\/a>/);
  assert.match(html, /<td>Admin connector \(Claude\) on this data<\/td><td>Off<\/td>/);
  assert.match(html, /data region GB, hosting GB, backups GB/);
  assert.doesNotMatch(html, /<input[^>]*type="checkbox"[^>]*name=/);
  assert.equal((await post("/admin/installation", { guest: "yes", confirm: "yes" })).status, 404, "one place to set them");
  assert.equal(await row(), undefined);
}));

test("All apps on only allows a flow; each app has its own tick; All apps off is off everywhere and keeps the ticks", () => withServerSettings(UK, async () => {
  const a = await newApp("Sums"), b = await newApp("Words");
  const { get, post } = await browser(await siteAdminAccount());
  const save = (fields) => post(PAGE, { self_signup_min_age: "13", ...fields, confirm: "yes" });

  await save({ "all:guest": "yes" });
  assert.equal(inst.installation().guest, true);
  assert.deepEqual([(await flowsOf(a.code)).guest, (await flowsOf(b.code)).guest], [false, false], "allowed, not switched on");

  const tick = { [`app:${a.code}:guest`]: "yes" };
  await save({ "all:guest": "yes", ...tick });
  assert.deepEqual([(await flowsOf(a.code)).guest, (await flowsOf(b.code)).guest], [true, false]);

  await save(tick);
  assert.equal((await flowsOf(a.code)).guest, false, "off for all apps");
  assert.match((await get(PAGE)).html, new RegExp(`name="app:${a.code}:guest" value="yes" checked`), "the tick is kept");
  await save({ "all:guest": "yes", ...tick });
  assert.equal((await flowsOf(a.code)).guest, true);
}));

test("the check page says which apps a change opens and closes, and changes nothing before the yes", () => withServerSettings({ ...inst.readInstallation(UK), school: true }, async () => {
  const a = await newApp("Sums"), b = await newApp("Words"), un = await newApp("New", { approved: false });
  await inst.saveAppFlows(pool, { [a.code]: { school: true } });
  const { post } = await browser(await siteAdminAccount());
  const r = await post(PAGE, { self_signup_min_age: "14", "all:guest": "yes", "all:pupil": "yes", [`app:${a.code}:guest`]: "yes", [`app:${b.code}:pupil_parent`]: "yes", [`app:${un.code}:pupil`]: "yes" });
  assert.equal(r.status, 200);
  assert.ok(r.html.includes(`Guest goes on in ${a.name}.`));
  assert.match(r.html, /Check first that Sums [^<]* already shows guests the Childline notice/);
  assert.match(r.html, /anyone who says they are 14 or over can make one/);
  assert.ok(r.html.includes(`Pupil is ticked for ${un.name}, but stays off until the app is approved.`));
  assert.ok(r.html.includes(`Pupil + Parent is ticked for ${b.name}, but stays off until All apps is on.`));
  assert.ok(r.html.includes(`School goes off in ${a.name}, also for people who already have an account.`));
  assert.equal(await row(), undefined);
  assert.deepEqual([(await flowsOf(a.code)).guest, (await flowsOf(a.code)).school], [false, true]);
}));

test("what is saved stays after a restart, whatever .env says", () => withServerSettings(UK, async () => {
  await inst.loadInstallation(pool);
  assert.equal(await row(), undefined, "starting up copies nothing");
  const { get, post } = await browser(await siteAdminAccount());
  const done = await post(PAGE, { "all:pupil": "yes", self_signup_min_age: "14", confirm: "yes" });
  assert.equal(done.status, 303);
  assert.equal(done.location, "/admin/sign-in-flows?done=saved");
  const now = inst.installation();
  assert.deepEqual([now.selfSignup, now.minSignupAge, now.parentHomeAccounts, now.schoolPickList], [true, 14, false, false]);
  assert.deepEqual([now.name, now.adminConnector, now.regionChecks, now.dataRegion], ["uk", false, true, "GB"], "the rest still come from the server");
  assert.match((await get(PAGE)).html, /Last saved/);
  inst._setInstallation({ ...UK, UMS_PARENT_HOME_ACCOUNTS: "on", UMS_SELF_SIGNUP: "off", UMS_ADMIN_CONNECTOR: "on" });
  await inst.loadInstallation(pool);
  assert.deepEqual([inst.installation().parentHomeAccounts, inst.installation().selfSignup, inst.installation().adminConnector], [false, true, true]);
}));

test("a save is audited with before and after, only the apps that changed, and flagged", () => withServerSettings({}, async () => {
  const acc = await siteAdminAccount(), a = await newApp("Sums");
  await newApp("Words");
  const { post } = await browser(acc);
  await post(PAGE, { "all:pupil": "yes", [`app:${a.code}:pupil`]: "yes", self_signup_min_age: "13", confirm: "yes" });
  const log = await one(`select * from audit_log where actor_account_id = $1 and action = 'admin.installation.update'`, [acc.id]);
  assert.deepEqual([log.outcome, log.flag, log.before.selfSignup, log.after.selfSignup], ["ok", "warn", false, true]);
  assert.ok(Object.keys(log.after.apps).includes(a.code));
  assert.deepEqual([log.before.apps[a.code].pupil, log.after.apps[a.code].pupil], [false, true]);
  assert.ok(!JSON.stringify(log.after.apps).includes("Words"));
}));

test("bad ages, forms without the token and people who aren't site admins change nothing", () => withServerSettings({}, async () => {
  const { post } = await browser(await siteAdminAccount());
  for (const age of ["12", "19", "13.5", "", "x"]) assert.equal((await post(PAGE, { self_signup_min_age: age, confirm: "yes" })).status, 400);
  assert.equal((await post(PAGE, { "all:pupil": "yes", self_signup_min_age: "13", confirm: "yes" }, { token: "wrong" })).status, 403);
  const plain = await one(`insert into account (keycloak_sub, email) values ($1,$2) returning *`, [randomUUID(), `in${++n}-${Date.now()}@example.test`]);
  const b = await browser(plain);
  assert.equal((await b.get(PAGE)).status, 403);
  assert.equal((await b.post(PAGE, { "all:pupil": "yes", self_signup_min_age: "13", confirm: "yes" }, { token: "x" })).status, 403);
  await assert.rejects(adminOp("admin.installation.update", { accountId: plain.id, body: { guest: true, selfSignup: true, minSignupAge: 13, parentHomeAccounts: true, schoolPickList: true, teacher: true, school: true, teacherNoSchool: true } }), /site admin/);
  assert.equal(await row(), undefined);
  assert.equal(inst.installation().selfSignup, false);
}));

test("the Apps page and its action can't change a flow; the page says which are on", () => withServerSettings({ ...inst.readInstallation({}), parentHomeAccounts: true }, async () => {
  const acc = await siteAdminAccount(), a = await newApp("Home");
  await adminOp("admin.app.update", { accountId: acc.id, params: { code: a.code }, body: { self_signup: true, parent_home_accounts: true } });
  assert.equal((await flowsOf(a.code)).pupil_parent, false);
  await inst.saveAppFlows(pool, { [a.code]: { pupil_parent: true } });
  const { html } = await (await browser(acc)).get("/admin/apps");
  assert.doesNotMatch(html, /name="(self_signup|no_school_classes)"/);
  assert.match(html, /Sign-in flows: Pupil \+ Parent\./);
}));

test("an app reads its own final answers; all other answers stay as they were", () => withServerSettings({ ...inst.readInstallation(UK), guest: true, selfSignup: true, schoolPickList: true, teacherNoSchool: true }, async () => {
  const a = await newApp("Sums");
  await inst.saveAppFlows(pool, { [a.code]: { guest: true, school: true, teacher_no_school: true } });
  const v = inst.appView(inst.installation(), a.code, await flowsOf(a.code));
  assert.equal(v.app, a.code);
  assert.deepEqual(v.flows, { guest: true, pupil: false, pupil_parent: false, teacher: false, school: false, teacher_no_school: true });
  assert.deepEqual([v.self_signup, v.parent_home_accounts, v.school_pick_list, v.teacher_no_school.enabled], [{ enabled: false, min_age: 13 }, false, false, true]);
  assert.deepEqual([v.country, v.show_monitoring_notice], ["GB", true]);
  assert.equal(await flowsOf("no-such-app"), null);
}));

test("migration 059: an app keeps School and Teacher only where a school uses it and the flow is on; the home tick covers both flows", async () => {
  const sql = (await import("node:fs")).readFileSync(new URL("../migrations/059_app_sign_in_flows.sql", import.meta.url), "utf8");
  const db = await owner.connect();
  const run = async (settings) => {
    await db.query("begin");
    try {
      await db.query(`create schema m059; set local search_path to m059`);
      await db.query(`create table app (code text, approved boolean, self_signup boolean); create table school_app (app_code text, enabled boolean); create table installation_settings (teacher boolean, school boolean)`);
      await db.query(`insert into app values ('used', true, true), ('unused', true, false), ('gone', false, false)`);
      await db.query(`insert into school_app values ('used', true), ('unused', false), ('gone', true)`);
      if (settings) await db.query(`insert into installation_settings values ($1,$2)`, settings);
      await db.query(sql);
      return Object.fromEntries((await db.query(`select * from app`)).rows.map((x) => [x.code, [x.guest, x.parent_home_accounts, x.teacher_flow, x.school_flow]]));
    } finally { await db.query("rollback"); }
  };
  try {
    const off = [false, false, false, false];
    assert.deepEqual(await run([false, true]), { used: [false, true, false, true], unused: off, gone: off });
    assert.deepEqual(await run([false, false]), { used: [false, true, false, false], unused: off, gone: off });
    assert.deepEqual(await run(null), { used: [false, true, false, false], unused: off, gone: off });
  } finally { db.release(); }
});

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
