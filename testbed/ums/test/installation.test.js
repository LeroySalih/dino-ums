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

test("the UK preset turns the GDPR rules on and the admin connector off", () => {
  const s = inst.readInstallation({ UMS_INSTALLATION: "uk", UMS_HOSTING_REGION: "gb", UMS_BACKUP_REGION: "GB" });
  assert.equal(s.selfSignup, true);
  assert.equal(s.minSignupAge, 13);
  assert.equal(s.parentHomeAccounts, true);
  assert.equal(s.schoolPickList, true);
  assert.equal(s.adminConnector, false);
  assert.equal(s.regionChecks, true);
  assert.equal(s.dataRegion, "GB");
  assert.deepEqual(inst.regionProblems(s), []);
});

test("each switch can be set on its own, over the preset", () => {
  const s = inst.readInstallation({ UMS_INSTALLATION: "sa", UMS_SELF_SIGNUP: "on", UMS_SELF_SIGNUP_MIN_AGE: "16", UMS_ADMIN_CONNECTOR: "off", UMS_SCHOOL_PICK_LIST: "yes" });
  assert.equal(s.selfSignup, true);
  assert.equal(s.minSignupAge, 16);
  assert.equal(s.adminConnector, false);
  assert.equal(s.schoolPickList, true);
  assert.equal(s.parentHomeAccounts, false);
  const uk = inst.readInstallation({ UMS_INSTALLATION: "uk", UMS_ADMIN_CONNECTOR: "on", UMS_REGION_CHECKS: "off" });
  assert.equal(uk.adminConnector, true);
  assert.equal(uk.regionChecks, false);
});

test("a setting it can't read stops UMS instead of falling back", () => {
  assert.throws(() => inst.readInstallation({ UMS_INSTALLATION: "fr" }), /UMS_INSTALLATION/);
  assert.throws(() => inst.readInstallation({ UMS_SELF_SIGNUP: "maybe" }), /UMS_SELF_SIGNUP must be on or off/);
  assert.throws(() => inst.readInstallation({ UMS_SELF_SIGNUP_MIN_AGE: "11" }), /13 to 18/);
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
  assert.deepEqual(v, { installation: "uk", self_signup: { enabled: true, min_age: 13 }, parent_home_accounts: true, school_pick_list: true });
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

test("site admin's Installation page lists every switch, read-only", async () => {
  const acc = await siteAdminAccount();
  let cookie;
  await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId: acc.id });
  const was = inst._setInstallation({ UMS_INSTALLATION: "uk", UMS_HOSTING_REGION: "GB", UMS_BACKUP_REGION: "GB" });
  try {
    const r = await fetch(`${base}/admin/installation`, { headers: { cookie } });
    assert.equal(r.status, 200);
    const html = await r.text();
    assert.match(html, /United Kingdom \(uk\)/);
    assert.match(html, /<td>Pupil self sign-up<\/td><td>On, 13 and over<\/td>/);
    assert.match(html, /<td>Admin connector \(Claude\) on this data<\/td><td>Off<\/td>/);
    assert.match(html, /data region GB, hosting GB, backups GB/);
    assert.match(html, /href="\/admin\/installation"[^>]*aria-current="page"/);
    assert.doesNotMatch(html, /<form/);
  } finally { inst._setInstallation(was); }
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
