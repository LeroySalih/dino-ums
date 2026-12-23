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
const SA = inst.readInstallation({});
const UK = inst.readInstallation({ UMS_INSTALLATION: "uk", UMS_HOSTING_REGION: "GB", UMS_BACKUP_REGION: "GB" });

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
const kc = fakeKeycloak();

before(async () => {
  await migrate({ log: () => {} });
  ss._setKeycloak(kc);
  _setAdminKeycloak({ loginDetails: async () => { throw new Error("no keycloak in this test"); } });
  const app = express();
  app.use(express.json());
  app.use("/signup/self", ss.selfSignup);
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
const cookieFrom = (res) => (res.headers.get("set-cookie") ?? "").split(";")[0];
const agree = () => { const v = currentVersions(); return `terms:${v.terms};privacy:${v.privacy}`; };
const mailOf = () => `self${++n}-${Date.now()}@example.test`;
const uname = () => `pupil_${++n}_${Date.now() % 100000}`;
const today = new Date(Date.UTC(2026, 11, 20));   // 20 December 2026

async function webCookie(accountId) {
  let cookie;
  const res = { cookie: (name, value) => { cookie = `${name}=${value}`; } };
  const s = await createWebSession(pool, res, { accountId });
  return { cookie, csrf: s.csrf };
}

// --- off by default: the Saudi installation stays schools only ---------------------

test("Saudi installation (default): no self sign-up pages, no link to them, rules refuse", async () => {
  inst._setInstallation(SA);
  assert.equal((await get("/signup/self")).status, 404);
  assert.equal((await post("/signup/self", { month: "1", year: "2000" })).status, 404);
  assert.equal((await post("/signup/self/account", { login: "x" })).status, 404);
  assert.doesNotMatch(await (await get("/signup")).text(), /signup\/self/);
  await assert.rejects(ss.createSelfSignedUpPupil({ given: "Ann", email: mailOf(), login: uname(), password: "long-enough", legalVersions: currentVersions(), kc: fakeKeycloak() }),
    { code: "self_signup_off" });
  assert.equal(ss.homeGroups(), "");
});

test("self sign-up on but pick-list off: /account/school is not there", async () => {
  inst._setInstallation(inst.readInstallation({ UMS_SELF_SIGNUP: "on" }));
  const made = await ss.createSelfSignedUpPupil({ given: "Ann", email: mailOf(), login: uname(), password: "long-enough", legalVersions: currentVersions() });
  const { cookie } = await webCookie(made.account_id);
  assert.equal((await get("/account/school", cookie)).status, 404);
  assert.doesNotMatch(await (await get("/account", cookie)).text(), /My school \(optional\)/);
});

// --- the age check ----------------------------------------------------------------

test("age check: 13 only once the whole month they turn 13 in has passed; bad answers are null", () => {
  assert.equal(ss.oldEnough({ year: 2013, month: 11 }, 13, today), true);    // 13 in Nov 2026
  assert.equal(ss.oldEnough({ year: 2013, month: 12 }, 13, today), false);   // turns 13 this month: not yet
  assert.equal(ss.oldEnough({ year: 2014, month: 1 }, 13, today), false);
  assert.equal(ss.oldEnough({ year: 2000, month: 6 }, 13, today), true);
  assert.equal(ss.oldEnough({ year: 2010, month: 6 }, 16, today), true);
  assert.equal(ss.oldEnough({ year: 2011, month: 6 }, 16, today), false);
  assert.equal(ss.oldEnough({ year: 2026, month: 12 }, 13, today), false);
  assert.equal(ss.oldEnough({ year: 2027, month: 1 }, 13, today), null);     // in the future
  assert.equal(ss.oldEnough({ year: 2000, month: 13 }, 13, today), null);
  assert.equal(ss.oldEnough({ year: "", month: "" }, 13, today), null);
  assert.equal(ss.oldEnough({ year: 1800, month: 1 }, 13, today), null);
});

test("the age page is neutral: asks month and year, nothing chosen, no hint of the age needed", async () => {
  inst._setInstallation(UK);
  const html = await (await get("/signup/self")).text();
  assert.match(html, /name="month"/);
  assert.match(html, /name="year"/);
  assert.match(html, /We don't keep it/);
  assert.doesNotMatch(html, /\b13\b|thirteen|over \d/i);
  assert.equal((html.match(/ selected/g) ?? []).length, 2);   // only the two "Choose" placeholders
  assert.match(await (await get("/signup")).text(), /Make my own account/);
});

test("under the age: refused, nothing kept, and this browser can't simply try another year", async () => {
  inst._setInstallation(UK);
  const before = (await one(`select count(*)::int as c from signup_session where kind = 'self'`)).c;
  const y = new Date().getUTCFullYear() - 10;
  const res = await post("/signup/self", { month: "1", year: String(y) });
  assert.equal(res.status, 403);
  assert.match(await res.text(), /Ask a parent or carer/);
  const no = cookieFrom(res);
  assert.match(no, /^ums_self_no=1$/);
  assert.equal((await one(`select count(*)::int as c from signup_session where kind = 'self'`)).c, before);
  const again = await post("/signup/self", { month: "1", year: "1990" }, no);
  assert.equal(again.status, 403);
  assert.equal((await get("/signup/self/account", no)).status, 403);
});

test("the account form needs a passed age check first", async () => {
  inst._setInstallation(UK);
  const r = await get("/signup/self/account");
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), "/signup/self");
  const p = await post("/signup/self/account", { given_name: "Ann", email: mailOf(), login: uname(), password: "long-enough", password2: "long-enough", agree: agree() });
  assert.equal(p.status, 303);
});

test("old enough: makes a private home account with no school, class or membership, no age kept", async () => {
  inst._setInstallation(UK);
  const age = await post("/signup/self", { month: "3", year: "2005" });
  assert.equal(age.status, 303);
  assert.match(age.headers.get("location"), /^\/signup\/self\/account/);
  const cookie = cookieFrom(age);
  assert.match(cookie, /^ums_self=/);
  const sid = cookie.split("=")[1];
  const sess = await one(`select * from signup_session where id = $1`, [sid]);
  assert.equal(JSON.stringify(sess).includes("2005"), false);

  assert.equal((await get("/signup/self/account", cookie)).status, 200);
  const login = uname();
  const form = await (await get("/signup/self/account", cookie)).text();
  assert.match(form, /name="email" type="email" required/);
  assert.match(form, /only for your account/, "says what the address is for");
  const email = mailOf();
  const none = await post("/signup/self/account", { given_name: "Ann", login, password: "long-enough", password2: "long-enough", agree: agree() }, cookie);
  assert.equal(none.status, 400, "no account without an email address");
  assert.match(await none.text(), /Type your email address/);
  const bad = await post("/signup/self/account", { given_name: "Ann", email, login, password: "long-enough", password2: "long-enough" }, cookie);
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /Tick the box/);

  const ok = await post("/signup/self/account", { given_name: "Ann", email, login, password: "long-enough", password2: "long-enough", agree: agree() }, cookie);
  assert.equal(ok.status, 200);
  const html = await ok.text();
  assert.match(html, new RegExp(login));
  assert.match(html, /My school \(optional\)/);   // pick-list on in uk: offered once, plainly optional

  const acc = await one(`select * from account where username = $1`, [login]);
  assert.ok(acc.self_signed_up_at);
  assert.equal(acc.email, email);
  assert.equal(acc.email_verified_at, null, "not confirmed until they open the link");
  assert.equal(acc.country_code, "GB");
  assert.equal("birth_year_month" in acc, false);
  const people = (await pool.query(`select p.id, p.given_name, p.family_name, g.kind from person p join "group" g on g.id = p.group_id where p.account_id = $1`, [acc.id])).rows;
  assert.equal(people.length, 1);
  assert.equal(people[0].kind, "home");
  assert.equal(people[0].family_name, null);
  assert.equal((await one(`select count(*)::int as c from membership where person_id = $1`, [people[0].id])).c, 0);
  assert.equal((await one(`select count(*)::int as c from class_member where person_id = $1`, [people[0].id])).c, 0);
  assert.deepEqual(await capsFor(pool, people[0].id), [{ r: "home_pupil" }]);
  assert.equal((await one(`select count(*)::int as c from legal_acceptance where account_id = $1 and context = 'self_signup'`, [acc.id])).c, 2);
  // The form can't be sent twice with the same age check.
  assert.equal((await post("/signup/self/account", { given_name: "Ann", email: mailOf(), login: uname(), password: "long-enough", password2: "long-enough", agree: agree() }, cookie)).status, 303);
  // Keycloak got the username, email and first name, and still has to check the address.
  const kcu = kc.users.get(acc.keycloak_sub);
  assert.equal(kcu.username, login);
  assert.equal(kcu.email, email);
  assert.equal(kcu.emailVerified, false);
  assert.equal(kcu.lastName, undefined);
});

test("account form checks: first name optional (GDPR rule 2), username (no email), password", () => {
  const ok = { given: "Ann", email: "ann@example.test", login: "ann_k", password: "long-enough", password2: "long-enough" };
  assert.equal(ss.checkSelfForm(ok), null);
  assert.equal(ss.checkSelfForm({ ...ok, given: " " }), null);
  assert.equal(ss.checkSelfForm({ ...ok, given: "" }), null);
  assert.match(ss.checkSelfForm({ ...ok, given: "x".repeat(61) }), /first name/);
  assert.match(ss.checkSelfForm({ ...ok, login: "ann@example.test" }), /no email/);
  assert.match(ss.checkSelfForm({ ...ok, email: "" }), /Type your email/);
  assert.match(ss.checkSelfForm({ ...ok, email: "ann@nowhere" }), /doesn't look right/);
  assert.match(ss.checkSelfForm({ ...ok, password: "ann@example.test", password2: "ann@example.test" }), /username or email/);
  assert.match(ss.checkSelfForm({ ...ok, password2: "different!" }), /different/);
  assert.match(ss.checkSelfForm({ ...ok, password: "ann_kxyz", password2: "ann_kxyz", login: "ann_kxyz" }), /username/);
});

test("a username already used anywhere is refused and no Keycloak user is left behind", async () => {
  inst._setInstallation(UK);
  const login = uname();
  await ss.createSelfSignedUpPupil({ given: "Ann", email: mailOf(), login, password: "long-enough", legalVersions: currentVersions() });
  const size = kc.users.size;
  await assert.rejects(ss.createSelfSignedUpPupil({ given: "Bo", email: mailOf(), login, password: "long-enough", legalVersions: currentVersions() }), { code: "login_taken" });
  assert.equal(kc.users.size, size);
});

test("an email address that already has an account is refused, with the way back in", async () => {
  inst._setInstallation(UK);
  const email = mailOf();
  await ss.createSelfSignedUpPupil({ given: "", email, login: uname(), password: "long-enough", legalVersions: currentVersions() });
  const size = kc.users.size;
  await assert.rejects(ss.createSelfSignedUpPupil({ given: "", email: email.toUpperCase(), login: uname(), password: "long-enough", legalVersions: currentVersions() }),
    (e) => e.code === "email_taken" && /Forgot your password/.test(e.message));
  assert.equal(kc.users.size, size);
});

// --- apps -------------------------------------------------------------------------

test("apps take self-signed-up pupils only once ticked, and only where self sign-up is on", async () => {
  inst._setInstallation(UK);
  const code = `self-app-${++n}`;
  await pool.query(`insert into app (code, name, keycloak_client_id, approved, purpose, data_used) values ($1,'Self app',$1,true,'p','d')`, [code]);
  assert.equal(await ss.homeAppAllowed(pool, code), false);
  const accId = (await one(`insert into account (keycloak_sub, email, is_platform_admin) values ($1,$2,true) returning id`, [randomUUID(), `sa${n}@example.test`])).id;
  await adminOp("admin.app.update", { accountId: accId, params: { code }, body: { self_signup: true } });
  assert.equal(await ss.homeAppAllowed(pool, code), true);
  assert.equal((await adminOp("admin.read.apps", { accountId: accId })).apps.find((a) => a.code === code).self_signup, true);
  assert.match(ss.homeGroups(), /'home'/);

  inst._setInstallation(SA);
  assert.equal(await ss.homeAppAllowed(pool, code), false);
  await assert.rejects(adminOp("admin.app.update", { accountId: accId, params: { code }, body: { self_signup: false } }), { code: "self_signup_off" });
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
  const made = await ss.createSelfSignedUpPupil({ given: "Ann", email: mailOf(), login: uname(), password: "long-enough", legalVersions: currentVersions() });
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
  inst._setInstallation(inst.readInstallation({ UMS_SELF_SIGNUP: "on" }));
  const made = await ss.createSelfSignedUpPupil({ given: "Ann", email: mailOf(), login: uname(), password: "long-enough", legalVersions: currentVersions() });
  await assert.rejects(tx((db) => ss.pickSchool(db, made.account_id, dirId)), { code: "pick_list_off" });
});

test("site admin report: counts only, only for schools 10 or more pupils chose", async () => {
  inst._setInstallation(UK);
  const tag = `r${Date.now()}`;
  await tx((db) => ss.loadDirectory(db, [{ ref: `${tag}-big`, name: `Big ${tag}` }, { ref: `${tag}-small`, name: `Small ${tag}` }], "GB"));
  const big = (await one(`select id from school_directory where ref = $1`, [`${tag}-big`])).id;
  const small = (await one(`select id from school_directory where ref = $1`, [`${tag}-small`])).id;
  for (let i = 0; i < 10; i++) {
    const m = await ss.createSelfSignedUpPupil({ given: "P", email: mailOf(), login: uname(), password: "long-enough", legalVersions: currentVersions() });
    await tx((db) => ss.pickSchool(db, m.account_id, big));
    if (i < 9) {
      const m2 = await ss.createSelfSignedUpPupil({ given: "Q", email: mailOf(), login: uname(), password: "long-enough", legalVersions: currentVersions() });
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
