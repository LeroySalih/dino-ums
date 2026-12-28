// GDPR day 7 (Leroy, Dec 20 2026): pupil self sign-up with a minimum age and
// the optional school pick-list, only where the installation switches them on
// (src/selfsignup.js). The Saudi installation (default) stays schools only.
import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const ss = await import("../src/selfsignup.js");
const { signup } = await import("../src/signup.js");
const wz = await import("../src/wizard.js");
const { web } = await import("../src/web.js");
const { siteAdmin } = await import("../src/siteadmin.js");
const { admin, adminOp, _setAdminKeycloak } = await import("../src/admin.js");
const { capsFor } = await import("../src/caps.js");
const { selfExport } = await import("../src/exports.js");
const { currentVersions } = await import("../src/legal.js");
const pn = await import("../src/pupilnotice.js");
const { createWebSession } = await import("../src/websession.js");
const inst = await import("../src/installation.js");

let base, server, n = 0;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const SA = { ...inst.readInstallation({}), guest: true, teacher: true, school: true }; // Guest, Teacher and School on, the home ways off
// The UK, with the ways to sign up at home switched on at Site admin > Installation.
const UK = { ...inst.readInstallation({ UMS_INSTALLATION: "uk", UMS_HOSTING_REGION: "GB", UMS_BACKUP_REGION: "GB" }), selfSignup: true, parentHomeAccounts: true, schoolPickList: true, guest: true, teacher: true, school: true };

function fakeKeycloak() {
  const users = new Map();
  return {
    users,
    findUserByUsername: async (u) => [...users.values()].find((x) => x.username === u) ?? null,
    findUserByEmail: async (e) => [...users.values()].find((x) => x.email === e) ?? null,
    createUser: async (u) => { const id = randomUUID(); users.set(id, { id, ...u }); return id; },
    deleteUser: async (id) => { users.delete(id); },
    withoutAccountPages: async (id) => { users.get(id).noAccountPages = true; },
  };
}
const kc = fakeKeycloak();

before(async () => {
  await migrate({ log: () => {} });
  ss._setKeycloak(kc);
  _setAdminKeycloak({ loginDetails: async () => { throw new Error("no keycloak in this test"); } });
  const app = express();
  app.use(express.json());
  app.use("/signup", wz.wizard);
  app.use("/signup", signup);
  app.use(web);
  app.use(siteAdmin);
  app.use("/v1/admin", admin);
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.code ?? "internal", message: err.message }));
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(() => { inst._setInstallation(SA); });
after(async () => { ss._setKeycloak(null); _setAdminKeycloak(null); inst._setInstallation(SA); server?.close(); await pool.end(); });

const get = (path, cookie) => fetch(base + path, { headers: cookie ? { cookie } : {}, redirect: "manual" });
const post = (path, form, cookie) => fetch(base + path, { method: "POST", redirect: "manual",
  headers: { "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(form) });
const mailOf = () => `self${++n}-${Date.now()}@example.test`;
const uname = () => `pupil_${++n}_${Date.now() % 100000}`;

async function webCookie(accountId) {
  let cookie;
  const res = { cookie: (name, value) => { cookie = `${name}=${value}`; } };
  const s = await createWebSession(pool, res, { accountId });
  return { cookie, csrf: s.csrf };
}

// --- off by default: the Saudi installation stays schools only ---------------------

test("Saudi installation (default): no self sign-up pages, no link to them, rules refuse", async () => {
  inst._setInstallation(SA);
  for (const path of ["/signup/pupil", "/signup/self", "/signup/pupil/username", "/signup/parent/child"]) assert.equal((await get(path)).status, 404, path);
  assert.equal((await post("/signup/pupil", { age: "15" })).status, 404);
  const start = await (await get("/signup")).text();
  assert.match(start, /Accounts come from your school/);
  assert.doesNotMatch(start, /signup\/(self|pupil)/);
  await assert.rejects(ss.createSelfSignedUpPupil({ email: mailOf(), login: uname(), password: "long-enough", legalVersions: currentVersions(), kc: fakeKeycloak() }),
    { code: "self_signup_off" });
});

test("self sign-up on but pick-list off: /account/school is not there", async () => {
  inst._setInstallation({ ...SA, selfSignup: true });
  const made = await ss.createSelfSignedUpPupil({ email: mailOf(), login: uname(), password: "long-enough", legalVersions: currentVersions() });
  const { cookie } = await webCookie(made.account_id);
  assert.equal((await get("/account/school", cookie)).status, 404);
  assert.doesNotMatch(await (await get("/account", cookie)).text(), /My school \(optional\)/);
});

// --- the age check ----------------------------------------------------------------

test("age check: the age typed, as a whole number; anything else is null", () => {
  assert.equal(ss.oldEnough("13", 13), true);
  assert.equal(ss.oldEnough(" 14 ", 13), true);
  assert.equal(ss.oldEnough("12", 13), false);
  assert.equal(ss.oldEnough("15", 16), false);
  for (const bad of ["", null, undefined, "0", "121", "13.5", "-13", "thirteen", "2013"]) assert.equal(ss.oldEnough(bad, 13), null, String(bad));
});

test("what can be wrong with a username, an email address or a password", () => {
  assert.equal(ss.usernameProblem("ann_k"), null);
  assert.match(ss.usernameProblem("ann@example.test"), /no email/);
  assert.match(ss.usernameProblem("an"), /3 to 30/);
  assert.equal(ss.emailProblem("ann@example.test"), null);
  assert.match(ss.emailProblem(""), /Type your email/);
  assert.match(ss.emailProblem("ann@nowhere"), /doesn't look right/);
  const who = { login: "ann_kxyz", email: "annabelle@example.test" };
  assert.equal(ss.passwordProblem("long-enough", who), null);
  assert.match(ss.passwordProblem("short", who), /at least 8/);
  assert.match(ss.passwordProblem("x".repeat(129), who), /longer than 128/);
  for (const same of ["ANN_kxyz", "annabelle@example.test", "annabelle"]) assert.match(ss.passwordProblem(same, who), /username or email/, same);
});

test("a username already used anywhere is refused and no Keycloak user is left behind", async () => {
  inst._setInstallation(UK);
  const login = uname();
  await ss.createSelfSignedUpPupil({ email: mailOf(), login, password: "long-enough", legalVersions: currentVersions() });
  const size = kc.users.size;
  await assert.rejects(ss.createSelfSignedUpPupil({ email: mailOf(), login, password: "long-enough", legalVersions: currentVersions() }), { code: "login_taken" });
  assert.equal(kc.users.size, size);
});

test("an email address that already has an account is refused, with the way back in", async () => {
  inst._setInstallation(UK);
  const email = mailOf();
  await ss.createSelfSignedUpPupil({ email, login: uname(), password: "long-enough", legalVersions: currentVersions() });
  const size = kc.users.size;
  await assert.rejects(ss.createSelfSignedUpPupil({ email: email.toUpperCase(), login: uname(), password: "long-enough", legalVersions: currentVersions() }),
    (e) => e.code === "email_taken" && /Forgot your password/.test(e.message));
  assert.equal(kc.users.size, size);
});

// --- apps -------------------------------------------------------------------------

test("apps take self-signed-up pupils only once ticked, also after Pupil is switched off", async () => {
  inst._setInstallation(UK);
  const code = `self-app-${++n}`;
  await pool.query(`insert into app (code, name, keycloak_client_id, approved, purpose, data_used) values ($1,'Self app',$1,true,'p','d')`, [code]);
  assert.equal(await ss.homeAppAllowed(pool, code), false);
  const accId = (await one(`insert into account (keycloak_sub, email, is_platform_admin) values ($1,$2,true) returning id`, [randomUUID(), `sa${n}@example.test`])).id;
  await adminOp("admin.app.update", { accountId: accId, params: { code }, body: { self_signup: true } });
  assert.equal(await ss.homeAppAllowed(pool, code), true);
  assert.equal((await adminOp("admin.read.apps", { accountId: accId })).apps.find((a) => a.code === code).self_signup, true);

  // Switched off: people who already have such an account keep the app, until the site admin unticks it.
  inst._setInstallation(SA);
  assert.equal(await ss.homeAppAllowed(pool, code), true);
  await adminOp("admin.app.update", { accountId: accId, params: { code }, body: { self_signup: false } });
  assert.equal(await ss.homeAppAllowed(pool, code), false);
});

// --- the school pick-list (rule 18) --------------------------------------------------

test("pick-list loads from our CSV or the GIAS download; closed schools stay off it", async () => {
  const ours = ss.parseDirectoryCsv("ref,name,town,status\nT1,\"Westfield High, Upper\",Westfield,open\nT2,Old School,Nowhere,closed\n");
  assert.deepEqual(ours.map((r) => [r.ref, r.name, r.status]), [["T1", "Westfield High, Upper", "open"], ["T2", "Old School", "closed"]]);
  const gias = ss.parseDirectoryCsv("\uFEFFURN,LA (name),EstablishmentName,EstablishmentStatus (name),Town\r\n900001,Somewhere,Made-up Academy,Open,Testtown\r\n900002,Somewhere,Shut School,Closed,Testtown\r\n");
  assert.deepEqual(gias.map((r) => [r.ref, r.name, r.town, r.status]), [["900001", "Made-up Academy", "Testtown", "open"], ["900002", "Shut School", "Testtown", "closed"]]);
  assert.throws(() => ss.parseDirectoryCsv("a,b\n1,2\n"), /ref/);
});

async function directory(tag) {
  const rows = [{ ref: `${tag}-1`, name: `Brookfield ${tag} School`, town: "Testtown" }, { ref: `${tag}-2`, name: `Closed ${tag} School`, status: "closed" }];
  await tx((db) => ss.loadDirectory(db, rows, "GB"));
  return (await one(`select id from school_directory where ref = $1`, [`${tag}-1`])).id;
}

test("a self-signed-up pupil picks a school from the list, sees it, changes or removes it", async () => {
  inst._setInstallation(UK);
  const tag = `d${Date.now()}`;
  const dirId = await directory(tag);
  const closedId = (await one(`select id from school_directory where ref = $1`, [`${tag}-2`])).id;
  const made = await ss.createSelfSignedUpPupil({ email: mailOf(), login: uname(), password: "long-enough", legalVersions: currentVersions() });
  const { cookie, csrf } = await webCookie(made.account_id);
  // They see the pupil privacy notice (KS3 to KS5) at their first sign-in to /account; seen here.
  const st = await pn.pupilNoticeStatus(pool, made.account_id);
  assert.equal(st.key_stage, "ks3-5");
  await tx((db) => pn.markPupilNoticeSeen(db, made.account_id, st));

  const page = await (await get("/account/school", cookie)).text();
  assert.match(page, /You don't have to tell us/);
  assert.match(page, /so we can tell your school|we may tell your school/);
  assert.doesNotMatch(page, /checked/);
  const found = await (await get(`/account/school?q=${encodeURIComponent(`brookfield ${tag}`)}`, cookie)).text();
  assert.match(found, new RegExp(`Brookfield ${tag} School`));
  assert.doesNotMatch(await (await get(`/account/school?q=${encodeURIComponent(`closed ${tag}`)}`, cookie)).text(), new RegExp(`Closed ${tag} School`));

  assert.equal((await post("/account/school", { csrf, directory_id: closedId }, cookie)).status, 404);
  const set = await post("/account/school", { csrf, directory_id: dirId }, cookie);
  assert.equal(set.status, 303);
  assert.equal((await ss.myPick(pool, made.account_id)).id, dirId);
  assert.match(await (await get("/account", cookie)).text(), new RegExp(`Brookfield ${tag} School`));
  assert.equal((await selfExport(pool, made.account_id)).school_pick.name, `Brookfield ${tag} School`);

  // No free text: only an id from the list is saved.
  assert.equal((await post("/account/school", { csrf, directory_id: "My own school name" }, cookie)).status, 400);

  const rm = await post("/account/school/remove", { csrf }, cookie);
  assert.equal(rm.status, 303);
  assert.equal(await ss.myPick(pool, made.account_id), null);
  assert.equal((await selfExport(pool, made.account_id)).school_pick, null);
});

test("school pupils and staff can't pick a school (only self-signed-up pupils)", async () => {
  inst._setInstallation(UK);
  const dirId = await directory(`s${Date.now()}`);
  const acc = (await one(`insert into account (keycloak_sub, email) values ($1,$2) returning id`, [randomUUID(), `st${++n}-${Date.now()}@example.test`])).id;
  await assert.rejects(tx((db) => ss.pickSchool(db, acc, dirId)), { code: "not_self_signed_up" });
  const { cookie } = await webCookie(acc);
  assert.equal((await get("/account/school", cookie)).status, 404);
  inst._setInstallation({ ...SA, selfSignup: true });
  const made = await ss.createSelfSignedUpPupil({ email: mailOf(), login: uname(), password: "long-enough", legalVersions: currentVersions() });
  await assert.rejects(tx((db) => ss.pickSchool(db, made.account_id, dirId)), { code: "pick_list_off" });
});

test("site admin report: counts only, only for schools 10 or more pupils chose", async () => {
  inst._setInstallation(UK);
  const tag = `r${Date.now()}`;
  await tx((db) => ss.loadDirectory(db, [{ ref: `${tag}-big`, name: `Big ${tag}` }, { ref: `${tag}-small`, name: `Small ${tag}` }], "GB"));
  const big = (await one(`select id from school_directory where ref = $1`, [`${tag}-big`])).id;
  const small = (await one(`select id from school_directory where ref = $1`, [`${tag}-small`])).id;
  for (let i = 0; i < 10; i++) {
    const m = await ss.createSelfSignedUpPupil({ email: mailOf(), login: uname(), password: "long-enough", legalVersions: currentVersions() });
    await tx((db) => ss.pickSchool(db, m.account_id, big));
    if (i < 9) {
      const m2 = await ss.createSelfSignedUpPupil({ email: mailOf(), login: uname(), password: "long-enough", legalVersions: currentVersions() });
      await tx((db) => ss.pickSchool(db, m2.account_id, small));
    }
  }
  const r = await ss.pickReport(pool);
  assert.equal(r.min, 10);
  assert.equal(r.schools.find((s) => s.name === `Big ${tag}`).pupils, 10);
  assert.equal(r.schools.some((s) => s.name === `Small ${tag}`), false);
  assert.deepEqual(Object.keys(r.schools[0]).sort(), ["name", "pupils", "ref", "town"]);

  const adm = (await one(`insert into account (keycloak_sub, email, is_platform_admin) values ($1,$2,true) returning id`, [randomUUID(), `ad${++n}-${Date.now()}@example.test`])).id;
  const { cookie } = await webCookie(adm);
  const html = await (await get("/admin/installation", cookie)).text();
  assert.match(html, new RegExp(`Big ${tag}`));
  assert.doesNotMatch(html, new RegExp(`Small ${tag}`));
  inst._setInstallation(SA);
  assert.doesNotMatch(await (await get("/admin/installation", cookie)).text(), /Schools chosen by pupils/);
});
