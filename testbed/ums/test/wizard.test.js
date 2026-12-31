// The sign-up wizard for home accounts, and a parent ending their permission
// (Leroy, Dec 27 2026; src/wizard.js, src/homeaccounts.js,
// docs/design/21-sign-up-wizard.md). Made-up people only.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const wz = await import("../src/wizard.js");
const ha = await import("../src/homeaccounts.js");
const ss = await import("../src/selfsignup.js");
const pn = await import("../src/pupilnotice.js");
const { signup } = await import("../src/signup.js");
const { web, _setEndKeycloakSession } = await import("../src/web.js");
const { _setSender } = await import("../src/mailer.js");
const { currentVersions } = await import("../src/legal.js");
const { appChanges } = await import("../src/changes.js");
const { createWebSession } = await import("../src/websession.js");
const inst = await import("../src/installation.js");

let base, server, n = 0, mails = [], mailFails = false, appCode;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const SA = { ...inst.readInstallation({}), guest: true, teacher: true, school: true }; // Guest, Teacher and School on, the home ways off
// The UK, with the ways to sign up at home switched on at Site admin > Installation.
const UK = { ...inst.readInstallation({ UMS_INSTALLATION: "uk", UMS_HOSTING_REGION: "GB", UMS_BACKUP_REGION: "GB" }), selfSignup: true, parentHomeAccounts: true, schoolPickList: true, guest: true, teacher: true, school: true };
const agree = () => { const v = currentVersions(); return `terms:${v.terms};privacy:${v.privacy}`; };
const uname = (p = "wiz") => `${p}_${++n}_${Date.now() % 100000}`;
const mailOf = (p = "wiz") => `${p}${++n}-${Date.now()}@example.test`;

const kc = {
  users: new Map(), endedSessions: [], endedUsers: [], down: false, refuse: null,
  findUserByUsername: async (u) => [...kc.users.values()].find((x) => x.username === u) ?? null,
  findUserByEmail: async (e) => [...kc.users.values()].find((x) => x.email === e) ?? null,
  async createUser(u) {
    if (kc.refuse) throw Object.assign(new Error(kc.refuse), { status: 400, code: "password_refused" });
    await new Promise((r) => setTimeout(r, 30));
    const id = randomUUID(); kc.users.set(id, { id, enabled: true, ...u }); return id;
  },
  deleteUser: async (id) => { kc.users.delete(id); },
  async withoutAccountPages(id) { if (kc.down) throw new Error("keycloak is down"); kc.users.get(id).noAccountPages = true; },
  async setEmail(id, email, { verified = true } = {}) { if (kc.down) throw new Error("keycloak is down"); Object.assign(kc.users.get(id), { email, emailVerified: verified }); },
  async setEnabled(id, enabled) { if (kc.down) throw new Error("keycloak is down"); kc.users.get(id).enabled = enabled; },
  endUserSessions: async (id) => { kc.endedUsers.push(id); },
  deleteSession: async (sid) => { kc.endedSessions.push(sid); },
};

before(async () => {
  await migrate({ log: () => {} });
  wz._setKeycloak(kc); ha._setKeycloak(kc); ss._setKeycloak(kc); _setEndKeycloakSession(kc.deleteSession);
  _setSender(async (m) => { if (mailFails) throw new Error("smtp is down"); mails.push(m); return true; });
  appCode = `wiz-app-${Date.now()}`;
  await pool.query(`insert into app (code, name, keycloak_client_id, approved, self_signup, parent_home_accounts, guest, purpose, data_used, return_urls) values ($1,'Sums App',$1,true,true,true,true,'p','d','{https://sums.example.test/}')`, [appCode]);
  await pool.query(`insert into app (code, name, keycloak_client_id, approved, purpose, data_used, return_urls) values ($1,'School App',$1,true,'p','d','{https://school.example.test/}')`, [`${appCode}-school`]);
  const app = express();
  app.use("/signup", wz.wizard);
  app.use("/signup", signup);
  // Stands in for /signup/callback after a sign-in at Keycloak.
  app.get("/test-callback", (req, res) => wz.continueParentWizard(req, res, { session: { return_to: null },
    payload: { sub: req.query.sub, email: req.query.email, email_verified: req.query.verified !== "no", sid: "kc-parent-session" }, app: null }));
  app.use(web);
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.code ?? "internal", message: err.message }));
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(() => { inst._setInstallation(UK); mails = []; mailFails = false; kc.down = false; kc.refuse = null; });
after(async () => {
  wz._setKeycloak(null); ha._setKeycloak(null); ss._setKeycloak(null); _setSender(null); inst._setInstallation(SA);
  server?.close(); await pool.end();
});

/** A browser: keeps its cookies, doesn't follow redirects. */
function browser() {
  const jar = new Map();
  const go = async (path, init = {}) => {
    const res = await fetch(path.startsWith("http") ? path : base + path, { redirect: "manual", ...init, headers: { ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}), ...init.headers } });
    for (const c of res.headers.getSetCookie()) {
      const [k, v] = c.split(";")[0].split("=");
      if (/expires=thu, 01 jan 1970/i.test(c)) jar.delete(k); else jar.set(k, v);
    }
    const html = (await res.text()).replaceAll("&#39;", "'").replaceAll("&quot;", '"');
    return { status: res.status, csp: res.headers.get("content-security-policy"), to: res.headers.get("location"), html, title: /<h1[^>]*>(.*?)<\/h1>/.exec(html)?.[1] ?? null };
  };
  return { jar, get: (p) => go(p), post: (p, form = {}) => go(p, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) }),
    async signIn(accountId) {
      const s = await createWebSession(pool, { cookie: (k, v) => jar.set(k, v) }, { accountId, kcSid: "kc-web-session" });
      return s.csrf;
    } };
}
const linkIn = (m) => /\/signup\/confirm\/[\w-]{43}/.exec(m.text)[0];
const rowOf = (b) => one(`select * from signup_wizard where id_hash = encode(sha256($1::bytea), 'hex')`, [b.jar.get("ums_wizard")]);
const PW = "purple-kite-42";

async function toStep(b, step, { login = uname(), email = mailOf(), app = appCode } = {}) {
  await b.post("/signup/pupil", { age: "14", app });
  for (const [s, form] of [["username", { login }], ["email", { email }], ["password", { password: PW }], ["data", { agree: agree() }]]) {
    if (s === step) break;
    const r = await b.post(`/signup/pupil/${s}`, form);
    assert.equal(r.status, 303, `${s}: ${r.html}`);
  }
  return { login, email };
}
async function parentTo(b, step, { email = mailOf("parent"), login = uname("kid") } = {}) {
  let r = await b.post("/signup/parent", { given: "Pat", family: "Lee", email, agree: agree(), app: appCode });
  assert.equal(r.to, "/signup/parent/check", r.html);
  if (step === "check") return { email, login };
  r = await b.post(linkIn(mails.at(-1)));
  assert.equal(r.to, "/signup/parent/password");
  for (const [s, form] of [["password", { password: "garden-lamp-77" }], ["child", { login, age7: "yes" }], ["child-password", { password: PW }],
    ["agree", { relationship: "guardian", responsibility: ha.PERMISSION.version, agree: agree() }]]) {
    if (s === step) break;
    r = await b.post(`/signup/parent/${s}`, form);
    assert.equal(r.status, 303, `${s}: ${r.html}`);
  }
  return { email, login };
}

// --- the first step ----------------------------------------------------------------------

test("who is this account for: Me and My child open; class link, My class and My school show greyed out", async () => {
  const r = await browser().get(`/signup?app=${appCode}&return_to=${encodeURIComponent("https://sums.example.test/play")}`);
  assert.equal(r.title, "Who is this account for?");
  assert.deepEqual([...r.html.matchAll(/<strong>(Me|Me \(with a class link\)|My child|My class|My school)<\/strong>/g)].map((m) => m[1]), ["Me", "Me (with a class link)", "My child", "My class", "My school"]);
  assert.deepEqual([...r.html.matchAll(/<a class="wz-opt" href="([^?"]+)/g)].map((m) => m[1]), ["/signup/pupil", "/signup/parent"]);
  assert.equal((r.html.match(/aria-disabled="true"/g) ?? []).length, 3);
  assert.match(r.html, /Creating an account for Sums App/);
  assert.match(r.html, /href="\/signup\/existing\?app=/);
  assert.doesNotMatch(r.html, /class="wz-flow"/, "no flow name before the choice");
  assert.doesNotMatch(r.html, / style="|<style|<script>/, "nothing inline: the pages' security policy blocks it");
});

// --- from an app whose flow is off: UMS refuses (Leroy, Dec 30 2026) ----------------------

const setApp = (code, on) => pool.query(`update app set ${Object.entries(on).map(([k, v]) => `${k} = ${v}`).join(", ")} where code = $1`, [code]);
const accounts = async () => (await one(`select count(*)::int as n from account`)).n;
/** Runs work() and checks that nobody got an account, in UMS or in Keycloak. */
async function nobodyMade(work) {
  const before = [await accounts(), kc.users.size];
  await work();
  assert.deepEqual([await accounts(), kc.users.size], before, "no account, no login");
}
const isRefused = (r, name = "School App", kind = "sign-up") => {
  assert.equal(r.status, 403, r.html);
  assert.equal(r.title, `${name} isn't open for ${kind} yet`);
};

test("an app with every flow off: UMS refuses its sign-ups on every page, and makes no account", () => nobodyMade(async () => {
  const app = `${appCode}-school`, b = browser();
  for (const p of ["/signup", "/signup/teacher", "/signup/pupil", "/signup/parent", "/signup/parent/signin", "/signup/join", "/signup/join/ABC234", "/signup/school"]) isRefused(await b.get(`${p}?app=${app}`));
  assert.match((await b.get(`/signup?app=${app}`)).html, /No account was made.*you can still sign in to it here.*href="\/account"/s);
  isRefused(await b.post("/signup/pupil", { age: "14", app }));
  isRefused(await b.post("/signup/parent", { given: "Pat", family: "Lee", email: mailOf(), agree: agree(), app }));
  isRefused(await b.post("/signup", { kind: "parent", agree: agree(), app }));
  isRefused(await b.post("/signup/school", { app }));
  assert.equal(b.jar.get("ums_wizard"), undefined, "no sign-up started");
  assert.equal(mails.length, 0);
  // Someone who has an account can still sign in, and UMS's own pages still sign people up.
  assert.match((await b.get(`/signup/existing?app=${app}`)).to, /openid-connect\/auth\?/);
  assert.equal((await b.get("/signup/pupil")).title, "How old are you?");
}));

test("an app that is switched off, or not approved, or keeps no personal data is refused too, not carried on without", async () => {
  const app = `${appCode}-gone`;
  await pool.query(`insert into app (code, name, keycloak_client_id, approved, self_signup, parent_home_accounts, purpose, data_used) values ($1,'Gone App',$1,true,true,true,'p','d')`, [app]);
  assert.equal((await browser().get(`/signup/pupil?app=${app}`)).status, 200);
  for (const [off, on] of [["status = 'retired'", "status = 'active'"], ["approved = false", "approved = true"], ["data_mode = 'no_personal_data'", "data_mode = 'school_agreement'"]]) {
    await pool.query(`update app set ${off} where code = $1`, [app]);
    isRefused(await browser().get(`/signup/pupil?app=${app}`), "Gone App");
    await pool.query(`update app set ${on} where code = $1`, [app]);
  }
});

test("only the flow that is off is refused; the page shows the other ways in", async () => {
  try {
    await setApp(appCode, { parent_home_accounts: false });
    const b = browser();
    const who = await b.get(`/signup?app=${appCode}`);
    assert.deepEqual([...who.html.matchAll(/<a class="wz-opt" href="([^?"]+)/g)].map((m) => m[1]), ["/signup/pupil"]);
    const r = await b.get(`/signup/parent?app=${appCode}`);
    isRefused(r, "Sums App", "this kind of sign-up");
    assert.match(r.html, new RegExp(`href="/signup\\?app=${appCode}">Other ways to sign up`));
    const young = await b.post("/signup/pupil", { age: "9", app: appCode });
    assert.doesNotMatch(young.html, /A parent or carer is here/);
    // With School on, a parent makes the account that links to a child at school.
    await setApp(appCode, { school_flow: true });
    assert.equal((await b.get(`/signup/parent?app=${appCode}`)).title, "Make a parent account");
    await setApp(appCode, { self_signup: false });
    assert.equal((await b.get(`/signup?app=${appCode}`)).title, "Accounts come from your school");
  } finally { await setApp(appCode, { parent_home_accounts: true, self_signup: true, school_flow: false }); }
});

test("Pupil switched off in the app half way: every step refuses, and no account is made", async () => {
  const b = browser();
  await toStep(b, "data");
  try {
    await setApp(appCode, { self_signup: false });
    await nobodyMade(async () => {
      for (const s of ["username", "email", "password", "data"]) isRefused(await b.get(`/signup/pupil/${s}`), "Sums App", "this kind of sign-up");
      isRefused(await b.post("/signup/pupil/data", { agree: agree() }), "Sums App", "this kind of sign-up");
      await assert.rejects(ss.createSelfSignedUpPupil({ login: uname(), email: mailOf(), password: PW, legalVersions: currentVersions(), appCode, kc }), { status: 403, code: "pupil_flow_off" });
    });
  } finally { await setApp(appCode, { self_signup: true }); }
  assert.equal((await b.post("/signup/pupil/data", { agree: agree() })).to, "/signup/pupil/check", "on again: they carry on");
  // An account that was made before the switch can still be finished.
  try {
    await setApp(appCode, { self_signup: false });
    assert.equal((await b.get("/signup/pupil/check")).status, 200);
    assert.equal((await b.post(linkIn(mails.at(-1)))).to, "/signup/pupil/done");
  } finally { await setApp(appCode, { self_signup: true }); }
});

test("switched off while Keycloak makes the login: the login goes again and there is no account", async () => {
  const make = kc.createUser;
  const offDuring = (col) => { kc.createUser = async (u) => { const id = await make(u); await setApp(appCode, { [col]: false }); return id; }; };
  try {
    const b = browser();
    await toStep(b, "data");
    offDuring("self_signup");
    await nobodyMade(async () => isRefused(await b.post("/signup/pupil/data", { agree: agree() }), "Sums App", "this kind of sign-up"));
    kc.createUser = make;
    const p = browser();
    await parentTo(p, "password");
    offDuring("parent_home_accounts");
    await nobodyMade(async () => isRefused(await p.post("/signup/parent/password", { password: "garden-lamp-77" }), "Sums App"));
    kc.createUser = make;
    await setApp(appCode, { self_signup: true, parent_home_accounts: true });
    await parentTo(p, "agree");
    offDuring("parent_home_accounts");
    await nobodyMade(async () => {
      const r = await p.post("/signup/parent/agree", { relationship: "guardian", responsibility: ha.PERMISSION.version, agree: agree() });
      isRefused(r, "Sums App", "this kind of sign-up");
      assert.match(r.html, /We didn't make an account for your child\. Your own account still works/);
    });
  } finally { kc.createUser = make; await setApp(appCode, { self_signup: true, parent_home_accounts: true }); }
});

test("Pupil + Parent switched off in the app half way: no parent account, no child's account, no more emails", async () => {
  const b = browser();
  await parentTo(b, "check");
  const refused = (r) => isRefused(r, "Sums App", "this kind of sign-up");
  try {
    await setApp(appCode, { parent_home_accounts: false });
    const sent = mails.length;
    await nobodyMade(async () => {
      refused(await b.get("/signup/parent/check"));
      refused(await b.post("/signup/parent/resend"));
      refused(await b.get("/signup/parent?fix"));
      assert.equal((await b.post(linkIn(mails.at(-1)))).to, "/signup/parent/password");
      refused(await b.post("/signup/parent/password", { password: "garden-lamp-77" }));
    });
    assert.equal(mails.length, sent);
  } finally { await setApp(appCode, { parent_home_accounts: true }); }
});

test("each installation switch opens only its own flow; with both off the wizard isn't there", async () => {
  inst._setInstallation({ ...SA, selfSignup: true });
  let r = await browser().get("/signup");
  assert.deepEqual([...r.html.matchAll(/<a class="wz-opt" href="([^?"]+)/g)].map((m) => m[1]), ["/signup/pupil"]);
  assert.match((await browser().get("/signup/parent")).html, /Make a parent account/, "parents of school pupils keep the page they had");
  const under = await browser().post("/signup/pupil", { age: "9" });
  assert.doesNotMatch(under.html, /A parent or carer is here/);
  inst._setInstallation({ ...SA, parentHomeAccounts: true });
  r = await browser().get("/signup");
  assert.deepEqual([...r.html.matchAll(/<a class="wz-opt" href="([^?"]+)/g)].map((m) => m[1]), ["/signup/parent"]);
  assert.equal((await browser().get("/signup/pupil")).status, 404);
  inst._setInstallation(SA);
  assert.match((await browser().get("/signup")).html, /Accounts come from your school/);
});

// --- Pupil ---------------------------------------------------------------------------------

test("the age question is neutral and refuses anything that isn't an age", async () => {
  const b = browser();
  const r = await b.get("/signup/pupil");
  assert.equal(r.title, "How old are you?");
  assert.match(r.html, /We don't keep your answer\./);
  assert.match(r.html, /Step 2 of 7/);
  assert.match(r.html, /class="wz-flow">Pupil</);
  assert.doesNotMatch(r.html.replace(/v=[0-9a-f]+/g, ""), /\b13\b|thirteen|old enough/i);
  assert.match(r.html, /id="age"[^>]*value=""/);
  const bad = await b.post("/signup/pupil", { age: "abc" });
  assert.equal(bad.status, 400);
  assert.match(bad.html, /role="alert">Type your age as a number\./);
  assert.equal((await b.get("/signup/self?app=x")).to, "/signup/pupil?app=x", "links from before the wizard");
});

test("under 13: a parent is needed, nothing is kept, this browser can't try again, and the parent can carry on in it", async () => {
  const b = browser();
  const before = (await one(`select count(*)::int as n from signup_wizard`)).n;
  const r = await b.post("/signup/pupil", { age: "12", app: appCode });
  assert.equal(r.status, 403);
  assert.equal(r.title, "You need a parent or carer for this");
  assert.match(r.html, /href="\/signup\/parent\?app=/);
  assert.match(r.html, /href="https:\/\/sums\.example\.test\/">Carry on as a guest/);
  assert.doesNotMatch(r.html.replace(/v=[0-9a-f]+/g, ""), /\b1[23]\b/);
  assert.equal(b.jar.get("ums_self_no"), "1", "the cookie holds no age");
  assert.equal((await one(`select count(*)::int as n from signup_wizard`)).n, before);
  assert.equal((await b.post("/signup/pupil", { age: "15" })).status, 403);
  assert.equal((await b.get("/signup/pupil")).status, 403);
  assert.equal((await b.get("/signup/parent")).title, "First, your own parent account");
});

test("Pupil from start to finish: private home account, email confirmed by the link, back to the app", async () => {
  const b = browser();
  const login = uname(), email = mailOf();
  const back = "https://sums.example.test/play";
  assert.equal((await b.post("/signup/pupil", { age: "13", app: appCode, return_to: back })).to, "/signup/pupil/username");
  assert.match((await b.get("/signup/pupil/username")).html, /Step 3 of 7/);
  assert.equal((await b.get("/signup/pupil/data")).to, "/signup/pupil/username", "no jumping ahead");
  assert.match((await b.post("/signup/pupil/username", { login: "me@example.test" })).html, /no email/);
  assert.equal((await b.post("/signup/pupil/username", { login: ` ${login.toUpperCase()} ` })).to, "/signup/pupil/email");
  assert.match((await b.post("/signup/pupil/email", { email: "nope" })).html, /doesn't look right/);
  assert.equal((await b.post("/signup/pupil/email", { email })).to, "/signup/pupil/password");
  assert.match((await b.post("/signup/pupil/password", { password: login })).html, /can't be the username or email/);
  assert.equal((await b.post("/signup/pupil/password", { password: PW })).to, "/signup/pupil/data");

  const notice = await b.get("/signup/pupil/data");
  assert.match(notice.html, /Other pupils can't see your work or your scores/);
  assert.doesNotMatch(notice.html, /name="agree"[^>]*checked/, "nothing ticked for them");
  assert.doesNotMatch(notice.html, new RegExp(PW), "the password never comes back to a page");
  assert.match((await b.post("/signup/pupil/data")).html, /Tick the box to carry on\./);
  assert.equal(await one(`select 1 from account where username = $1`, [login]), undefined, "no account before the tick");

  // What is typed is unreadable in the database without this browser's cookie.
  const row = await rowOf(b);
  for (const secret of [login, email, PW]) assert.equal(row.sealed.includes(Buffer.from(secret)), false);
  assert.throws(() => wz.unseal("another-cookie", row.sealed));
  assert.equal(wz.unseal(b.jar.get("ums_wizard"), row.sealed).password, PW);

  assert.equal((await b.post("/signup/pupil/data", { agree: agree() })).to, "/signup/pupil/check");
  const a = await one(`select * from account where username = $1`, [login]);
  assert.ok(a.self_signed_up_at);
  assert.equal(a.email, email);
  assert.equal(a.email_verified_at, null);
  assert.equal(a.age_check_method, "self_declared_age");
  assert.equal(a.age_check_min_age, 13);
  assert.equal(a.display_name, null);
  assert.deepEqual((await pool.query(`select document from legal_acceptance where account_id = $1 and context = 'self_signup' order by document`, [a.id])).rows.map((x) => x.document), ["privacy", "terms"]);
  assert.equal((await pn.pupilNoticeStatus(pool, a.id)).needs_showing, false, "they have just read it");
  assert.equal(wz.unseal(b.jar.get("ums_wizard"), (await rowOf(b)).sealed).password, null, "the password is dropped at once");
  assert.equal((await b.get("/signup/pupil/username")).to, "/signup/pupil/check", "no second account from the same sign-up");

  const wait = await b.get("/signup/pupil/check");
  assert.match(wait.html, new RegExp(`We sent a link to <strong>${email}`));
  assert.match(wait.html, /data-wizard-poll="\/signup\/wizard-status"/);
  assert.deepEqual(JSON.parse((await b.get("/signup/wizard-status")).html), { waiting: true });
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, email);
  assert.doesNotMatch(mails[0].text, new RegExp(login), "no username in the email");

  // Opened on another device: opening changes nothing, the button does.
  const phone = browser(), link = linkIn(mails[0]);
  assert.equal((await phone.get(link)).title, "Is this your email address?");
  assert.equal((await one(`select email_verified_at from account where id = $1`, [a.id])).email_verified_at, null);
  assert.match((await phone.post(link)).html, /Go back to the page where you were making your account/);
  assert.ok((await one(`select email_verified_at from account where id = $1`, [a.id])).email_verified_at);
  assert.equal(kc.users.get(a.keycloak_sub).emailVerified, true, "Keycloak won't ask again");
  assert.deepEqual(JSON.parse((await b.get("/signup/wizard-status")).html), { waiting: false });

  assert.equal((await b.get("/signup/pupil/check")).to, "/signup/pupil/done");
  const done = await b.get("/signup/pupil/done");
  assert.equal(done.title, "Your account is ready");
  assert.match(done.html, /Go to Sums App/);
  assert.match(done.html, /Add my school \(optional\)/);
  const go = await b.post("/signup/pupil/go");
  const at = new URL(go.to);
  assert.equal(at.searchParams.get("login_hint"), login);
  const s = await one(`select kind, next_path from signup_session where id = $1`, [at.searchParams.get("state")]);
  assert.equal(s.kind, "web");
  assert.equal(b.jar.has("ums_wizard"), false);
  await b.signIn(a.id);
  assert.equal((await b.get(s.next_path)).to, back, "back where the app sent them from");
});

test("pressing the button twice makes one account and no error", async () => {
  const b = browser();
  const { login } = await toStep(b, "data");
  const both = await Promise.all([b.post("/signup/pupil/data", { agree: agree() }), b.post("/signup/pupil/data", { agree: agree() })]);
  assert.deepEqual(both.map((r) => r.to), ["/signup/pupil/check", "/signup/pupil/check"]);
  assert.equal((await one(`select count(*)::int as n from account where username = $1`, [login])).n, 1);
  assert.equal(mails.length, 1);
});

test("a pupil fixes a wrong address: the new one gets a link and the old link stops working", async () => {
  const b = browser();
  const { login, email } = await toStep(b, null);
  const old = linkIn(mails[0]);
  assert.match((await b.get("/signup/pupil/email")).html, new RegExp(`value="${email}"`));
  const right = mailOf("right");
  assert.equal((await b.post("/signup/pupil/email", { email: right })).to, "/signup/pupil/check");
  assert.equal(mails.at(-1).to, right);
  assert.equal((await browser().get(old)).status, 410);
  assert.equal((await b.post(old)).status, 410);
  const a = await one(`select * from account where username = $1`, [login]);
  assert.equal(a.email, right);
  assert.deepEqual([kc.users.get(a.keycloak_sub).email, kc.users.get(a.keycloak_sub).emailVerified], [right, false]);
  assert.equal((await b.post(linkIn(mails.at(-1)))).to, "/signup/pupil/done");
  assert.equal((await b.post("/signup/pupil/email", { email: mailOf() })).to, "/signup/pupil/done", "a confirmed address can't be changed here");
  assert.equal((await one(`select email from account where id = $1`, [a.id])).email, right);
});

test("'Send it again' works a few times, then stops; an email that can't be sent is said so", async () => {
  const b = browser();
  mailFails = true;
  await toStep(b, null);
  assert.match((await b.get("/signup/pupil/check")).html, /We couldn't send the email just now/);
  assert.doesNotMatch((await b.get("/signup/pupil/check")).html, /We sent a link/);
  mailFails = false;
  assert.equal((await b.post("/signup/pupil/resend")).to, "/signup/pupil/check?sent");
  assert.match((await b.get("/signup/pupil/check?sent")).html, /Sent again\. Look in your junk folder too\./);
  for (let i = 0; i < 6; i++) await b.post("/signup/pupil/resend");
  assert.equal(mails.length, 4, "five tries in all, the first of which failed");
  assert.match((await b.get("/signup/pupil/check?sent")).html, /We have sent a few emails already/);
});

test("taken usernames and addresses are refused at their own step; a password from a data breach goes back to the password", async () => {
  const first = browser();
  const { login, email } = await toStep(first, null);
  const b = browser();
  await toStep(b, "username");
  assert.match((await b.post("/signup/pupil/username", { login })).html, /already used/);
  await b.post("/signup/pupil/username", { login: uname() });
  assert.match((await b.post("/signup/pupil/email", { email: email.toUpperCase() })).html, /already has an account/);
  await b.post("/signup/pupil/email", { email: mailOf() });
  await b.post("/signup/pupil/password", { password: PW });
  kc.refuse = "That password has appeared in a data breach somewhere, so it is easy to guess. Please choose a different one.";
  const r = await b.post("/signup/pupil/data", { agree: agree() });
  assert.equal(r.title, "Choose a password");
  assert.match(r.html, /data breach/);
  kc.refuse = null;
  assert.equal((await b.post("/signup/pupil/password", { password: "another-good-1" })).to, "/signup/pupil/data");
  assert.equal((await b.post("/signup/pupil/data", { agree: agree() })).to, "/signup/pupil/check");

  // Taken by someone else while this pupil was reading.
  const c = browser();
  const mine = await toStep(c, "data");
  await ss.createSelfSignedUpPupil({ login: mine.login, email: mailOf(), password: PW, legalVersions: currentVersions() });
  assert.equal((await c.post("/signup/pupil/data", { agree: agree() })).title, "Choose a username");
});

test("Back keeps what was typed (never the password), and changing an answer goes on step by step", async () => {
  const b = browser();
  const { login } = await toStep(b, "data");
  const r = await b.get("/signup/pupil/username?back");
  assert.match(r.html, new RegExp(`value="${login}"`));
  assert.match(r.html, /wz-bck/);
  assert.doesNotMatch((await b.get("/signup/pupil/password")).html, /purple/);
  assert.equal((await b.post("/signup/pupil/username", { login: uname() })).to, "/signup/pupil/email");
});

test("without a sign-up in progress every step starts again; expired ones are swept", async () => {
  for (const s of ["username", "email", "password", "data", "check", "done"]) assert.equal((await browser().get(`/signup/pupil/${s}`)).to, "/signup/pupil", s);
  for (const s of ["check", "password", "child", "child-password", "agree", "done"]) assert.equal((await browser().get(`/signup/parent/${s}`)).to, "/signup/parent", s);
  for (const p of ["/signup/pupil/username", "/signup/pupil/go", "/signup/pupil/resend", "/signup/parent/agree", "/signup/parent/go", "/signup/parent/another"]) assert.match((await browser().post(p)).to, /^\/signup\/(pupil|parent)$/, p);
  assert.equal((await browser().get(`/signup/confirm/${"x".repeat(43)}`)).status, 410);
  const b = browser();
  await toStep(b, "email");
  await pool.query(`update signup_wizard set expires_at = now() - interval '1 minute' where id_hash = encode(sha256($1::bytea), 'hex')`, [b.jar.get("ums_wizard")]);
  assert.equal((await b.get("/signup/pupil/email")).to, "/signup/pupil");
  await wz.sweepWizards(pool);
  assert.equal(await rowOf(b), undefined);
});

// --- Pupil + Parent ---------------------------------------------------------------------------

test("Pupil + Parent from start to finish: the parent's email is checked first, then the child; the parent is told by email", async () => {
  const b = browser();
  const page = await b.get(`/signup/parent?app=${appCode}`);
  assert.equal(page.title, "First, your own parent account");
  assert.match(page.html, /class="wz-flow">Pupil \+ Parent</);
  assert.doesNotMatch(page.html, /type="checkbox"[^>]*checked/);
  assert.match((await b.post("/signup/parent", { email: mailOf(), agree: agree() })).html, /first and last name/);
  assert.match((await b.post("/signup/parent", { given: "Pat", family: "Lee", email: mailOf() })).html, /Tick the box to agree/);

  const { email, login } = await parentTo(b, "check");
  assert.equal(await one(`select 1 from account where email = $1`, [email]), undefined, "no account before the address is confirmed");
  assert.equal((await b.get("/signup/parent/password")).to, "/signup/parent/check");
  assert.match((await b.get("/signup/parent?fix")).html, new RegExp(`value="${email}"`));
  assert.equal((await b.post(linkIn(mails.at(-1)))).to, "/signup/parent/password");
  assert.match((await b.get("/signup/parent/password")).html, /Step 4 of 7/);
  assert.equal((await b.post("/signup/parent/password", { password: "garden-lamp-77" })).to, "/signup/parent/child");
  const parent = await one(`select * from account where email = $1`, [email]);
  assert.ok(parent.email_verified_at && parent.parent_signed_up_at);
  assert.equal(parent.display_name, "Pat Lee");
  assert.equal(kc.users.get(parent.keycloak_sub).emailVerified, true);

  const child = await b.get("/signup/parent/child");
  assert.match(child.html, /Not their real name/);
  assert.doesNotMatch(child.html, /first name/i, "no name is asked for the child");
  assert.equal((await b.post("/signup/parent/child", { login, age7: "yes" })).to, "/signup/parent/child-password");
  assert.match((await b.post("/signup/parent/child-password", { password: login })).html, /can't be the username/);
  assert.equal((await b.post("/signup/parent/child-password", { password: PW })).to, "/signup/parent/agree");

  const check = await b.get("/signup/parent/agree");
  assert.match(check.html, new RegExp(login));
  assert.match(check.html, /You can end this at any time\. Your child's sign-in stops at once, and we delete their data 90 days later\./);
  assert.doesNotMatch(check.html, /type="(checkbox|radio)"[^>]*checked/);
  // The words Leroy agreed on Dec 28 2026. If they change, PERMISSION.version changes too.
  assert.equal(ha.PERMISSION.version, "2026-12-28");
  const inOrder = ["We keep your child's username, a scrambled password, their work and marks, and when they sign in. We use them so that your child can learn at home. We delete them 90 days after you end your permission.",
    'href="/legal/pupils/ks2"', "Read the privacy notice for ages 7 to 11 with your child",
    "I have parental responsibility for this child, and I give permission for them to have an account and use the apps at home.",
    "Parental responsibility means the legal rights and duties a parent has for a child. Not every carer or step-parent has it. If you are not sure, ask someone who does to set up the account.",
    "I agree to the "].map((t) => check.html.indexOf(t));
  assert.ok(inOrder.every((at, i) => at > (inOrder[i - 1] ?? 0)), `all there, in this order: ${inOrder}`);
  assert.equal(ha.HOME_END_DAYS, 90, "the words say 90 days");
  assert.match((await b.post("/signup/parent/agree", { relationship: "father", responsibility: "2026-01-01", agree: agree() })).html, /parental responsibility for the child/,
    "a box with older words doesn't count");
  assert.match((await b.post("/signup/parent/agree", { responsibility: ha.PERMISSION.version, agree: agree() })).html, /how you are related/);
  const half = await b.post("/signup/parent/agree", { relationship: "father", agree: agree() });
  assert.match(half.html, /parental responsibility for the child/);
  assert.match(half.html, /value="father" checked/, "what they chose stays");
  assert.match((await b.post("/signup/parent/agree", { relationship: "father", responsibility: ha.PERMISSION.version })).html, /Tick the box to agree/);
  mails = [];
  assert.equal((await b.post("/signup/parent/agree", { relationship: "father", responsibility: ha.PERMISSION.version, agree: agree() })).to, "/signup/parent/done");

  const kid = await one(`select * from account where username = $1`, [login]);
  assert.equal(kid.home_parent_account_id, parent.id);
  assert.equal(kid.email, null);
  assert.equal(kid.display_name, null);
  const rec = await one(`select relationship, responsibility, permission_version, ip, ended_at from parent_acceptance where account_id = $1`, [parent.id]);
  assert.deepEqual(rec, { relationship: "father", responsibility: true, permission_version: ha.PERMISSION.version, ip: null, ended_at: null }, "no IP address in the permission record");
  assert.ok((await one(`select ip from legal_acceptance where account_id = $1 and document = 'terms'`, [parent.id])).ip, "the record of the Terms keeps its own");
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, email);
  assert.match(mails[0].text, /end your permission/);
  assert.doesNotMatch(mails[0].text, new RegExp(login), "no username in the email");

  const done = await b.get("/signup/parent/done");
  assert.match(done.html, /We have sent you an email to say this account was made/);
  assert.equal((await b.get("/signup/parent/agree")).to, "/signup/parent/done", "the same child isn't made twice");

  // Another child on the same parent account, with their own password and their own agreement.
  assert.equal((await b.post("/signup/parent/another")).to, "/signup/parent/child");
  assert.match((await b.get("/signup/parent/child")).html, /id="login"[^>]*value=""/);
  await b.post("/signup/parent/child", { login: uname("kid"), age7: "yes" });
  await b.post("/signup/parent/child-password", { password: PW });
  assert.equal((await b.post("/signup/parent/agree", { relationship: "father", responsibility: ha.PERMISSION.version, agree: agree() })).to, "/signup/parent/done");
  assert.equal((await ha.homeChildren(pool, parent.id)).length, 2);
});

test("the child's first sign-in: the parent is signed out, then a short notice says the parent can see progress, then the app", async () => {
  const b = browser();
  const { login } = await parentTo(b, null);
  const parentId = (await one(`select home_parent_account_id as id from account where username = $1`, [login])).id;
  await b.signIn(parentId);
  kc.endedSessions = [];
  const go = await b.post("/signup/parent/go");
  assert.equal(new URL(go.to).searchParams.get("login_hint"), login);
  assert.equal(new URL(go.to).searchParams.get("prompt"), "login");
  assert.deepEqual(kc.endedSessions, ["kc-web-session"]);
  assert.equal(b.jar.has("ums_web"), false);
  const s = await one(`select next_path from signup_session where id = $1`, [new URL(go.to).searchParams.get("state")]);

  const kid = await one(`select id from account where username = $1`, [login]);
  const csrf = await b.signIn(kid.id);
  const w = await b.get(s.next_path);
  assert.equal(w.title, "How we look after your data");
  assert.match(w.html, /Your parent can see your progress\./);
  assert.match(w.html, /href="[^"]*\/legal\/pupils\/ks2"/);
  assert.match(w.html, /<a href="\/legal\/pupils\/ks3-5"[^>]*>Are you 11 or over\? Read the notice for ages 11 to 18<\/a>/);
  assert.match(w.html, /Go to Sums App/);
  // The browser blocks a form that ends at another site unless the page allows it.
  assert.match(w.csp, /form-action [^;]*https:\/\/sums\.example\.test(;|$)/);
  assert.match((await b.get(`/account/pupil-notice?app=${appCode}&return_to=https://sums.example.test/play`)).csp, /form-action [^;]*https:\/\/sums\.example\.test(;|$)/);
  assert.doesNotMatch((await b.get(`/account/pupil-notice?app=${appCode}&return_to=https://evil.example.test/`)).csp, /evil/);
  const f = Object.fromEntries([...w.html.matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
  assert.equal(f.csrf, csrf);
  assert.equal((await b.post("/account/pupil-notice", f)).to, "https://sums.example.test/");
  assert.equal((await pn.pupilNoticeStatus(pool, kid.id)).needs_showing, false);
  assert.equal((await b.get(s.next_path)).to, "https://sums.example.test/", "only once");
  assert.match((await b.get("/account")).html, /Your parent or carer can see how you are getting on/, "a lasting sign on My account");
});

test("a parent who has an account signs in and goes straight to the child, in 5 steps", async () => {
  const b = browser();
  const { email } = await parentTo(b, "child");
  const parent = await one(`select * from account where email = $1`, [email]);
  const start = await browser().get(`/signup/parent/signin?app=${appCode}`);
  const s = await one(`select kind, app_code, next_path from signup_session where id = $1`, [new URL(start.to).searchParams.get("state")]);
  assert.deepEqual(s, { kind: "parent", app_code: appCode, next_path: "wizard" });
  assert.match(start.to, /\/protocol\/openid-connect\/auth\?/, "Keycloak's sign-in page, not its registration");

  const c = browser();
  assert.equal((await c.get(`/test-callback?sub=${parent.keycloak_sub}&email=${email}`)).to, "/signup/parent/child");
  assert.match((await c.get("/signup/parent/child")).html, /Step 3 of 5/);
  const login = uname("kid");
  await c.post("/signup/parent/child", { login, age7: "yes" });
  await c.post("/signup/parent/child-password", { password: PW });
  await c.post("/signup/parent/agree", { relationship: "mother", responsibility: ha.PERMISSION.version, agree: agree() });
  kc.endedSessions = [];
  await c.post("/signup/parent/go");
  assert.deepEqual(kc.endedSessions, ["kc-parent-session"], "the parent's sign-in ends before the child's starts");

  // Not a parent: no account, a pupil's, or an address never confirmed.
  assert.match((await c.get(`/test-callback?sub=${randomUUID()}`)).to, /signin=none/);
  const kid = await one(`select keycloak_sub from account where username = $1`, [login]);
  assert.match((await c.get(`/test-callback?sub=${kid.keycloak_sub}&verified=no`)).to, /signin=(email|pupil)/);
  const pupil = await ss.createSelfSignedUpPupil({ login: uname(), email: mailOf(), password: PW, legalVersions: currentVersions() });
  const sub = (await one(`select keycloak_sub from account where id = $1`, [pupil.account_id])).keycloak_sub;
  const no = (await c.get(`/test-callback?sub=${sub}&email=x`)).to;
  assert.match(no, /signin=pupil/);
  assert.match((await c.get(no)).html, /That is a pupil's account/);
});

test("My account's 'set up an account for my child' opens the child's steps; only for a verified parent", async () => {
  const b = browser();
  const { email } = await parentTo(b, "child");
  const parent = await one(`select id from account where email = $1`, [email]);
  const c = browser();
  await c.signIn(parent.id);
  assert.match((await c.get("/account")).html, /Set up an account for my child at home/);
  assert.equal((await c.get("/account/children/new")).to, "/signup/parent/child");
  assert.equal((await c.get("/signup/parent/child")).title, "Now your child");
  const plain = await one(`insert into account (keycloak_sub, email) values ($1,$2) returning id`, [randomUUID(), mailOf()]);
  const d = browser();
  await d.signIn(plain.id);
  assert.equal((await d.get("/account/children/new")).status, 403);
  inst._setInstallation(SA);
  assert.equal((await c.get("/account/children/new")).status, 404);
  assert.doesNotMatch((await c.get("/account")).html, /Set up an account for my child/);
});

test("a parent's address that has an account already is refused, with the way to sign in", async () => {
  const b = browser();
  const { email } = await parentTo(b, "child");
  const r = await browser().post("/signup/parent", { given: "Pat", family: "Lee", email, agree: agree() });
  assert.equal(r.status, 400);
  assert.match(r.html, /already has an account/);
  assert.match(r.html, /\/signup\/parent\/signin/);
});

// --- home accounts start at 7 years old (Leroy, Dec 29 2026) --------------------------------------------

test("a parent confirms each child is 7 years old or over; the box starts empty and nothing about it is kept", async () => {
  const b = browser();
  const { email } = await parentTo(b, "child");
  const page = await b.get("/signup/parent/child");
  assert.match(page.html, /Home accounts are for children 7 years old or over\./);
  assert.match(page.html, /<input class="kp-checkbox" type="checkbox" name="age7" value="yes"><span>My child is 7 years old or over\.<\/span>/);
  const login = uname("kid");
  const no = await b.post("/signup/parent/child", { login });
  assert.equal(no.status, 400);
  assert.match(no.html, /role="alert">Tick the box if your child is 7 years old or over\. Younger children can't have a home account\./);
  assert.match(no.html, new RegExp(`value="${login}"`), "the username typed stays");
  assert.doesNotMatch(no.html, /aria-invalid/, "the username isn't what is wrong");
  assert.equal((await b.get("/signup/parent/child-password")).to, "/signup/parent/child", "no way past it");
  assert.match((await b.post("/signup/parent/child", { login: "no", age7: "yes" })).html, /name="age7" value="yes" checked/, "a tick stays when the username is wrong");
  assert.equal((await b.post("/signup/parent/child", { login, age7: "yes" })).to, "/signup/parent/child-password");
  assert.equal("age7" in wz.unseal(b.jar.get("ums_wizard"), (await rowOf(b)).sealed), false, "not kept, even while signing up");
  await b.post("/signup/parent/child-password", { password: PW });
  await b.post("/signup/parent/agree", { relationship: "mother", responsibility: ha.PERMISSION.version, agree: agree() });
  await b.post("/signup/parent/another");
  assert.doesNotMatch((await b.get("/signup/parent/child")).html, /name="age7"[^>]*checked/, "asked again for the next child");
  const parent = await one(`select id from account where email = $1`, [email]);
  const kept = await pool.query(`select after from audit_log where actor_account_id = $1`, [parent.id]);
  assert.ok(kept.rowCount);
  assert.doesNotMatch(JSON.stringify(kept.rows), /year|age7/i);
});

// --- no name typed at Keycloak (Leroy, Dec 28 2026) ------------------------------------------------

test("a home account can't open Keycloak's own account pages, and isn't made if that can't be set", async () => {
  const b = browser();
  const { login } = await toStep(b, "data");
  kc.down = true;
  assert.equal((await b.post("/signup/pupil/data", { agree: agree() })).status, 500);
  assert.equal(await one(`select 1 from account where username = $1`, [login]), undefined);
  assert.equal(await kc.findUserByUsername(login), null, "no login left behind");
  kc.down = false;
  await b.post("/signup/pupil/data", { agree: agree() });
  assert.equal((await kc.findUserByUsername(login)).noAccountPages, true);
  const p = await parentTo(browser(), null);
  assert.equal((await kc.findUserByUsername(p.login)).noAccountPages, true);
  assert.equal((await kc.findUserByEmail(p.email)).noAccountPages, undefined, "a parent keeps theirs");
});

test("home accounts made before lose Keycloak's account pages too; names already stored stay; others are left alone", async () => {
  const pupil = await toStep(browser(), null), family = await parentTo(browser(), null);
  const ids = (await pool.query(`select id, keycloak_sub, username from account where username = any($1)`, [[pupil.login, family.login]])).rows;
  await pool.query(`update account set display_name = 'Robin' where id = $1`, [ids[0].id]);
  const staff = await one(`insert into account (keycloak_sub, email) values ($1,$2) returning keycloak_sub`, [randomUUID(), mailOf("staff")]);
  const done = [];
  const old = { withoutAccountPages: async (id) => { if (id === ids[1].keycloak_sub && !old.up) throw new Error("keycloak is down"); done.push(id); } };
  const first = await ha.closeHomeAccountPages({ kc: old });
  assert.equal(first.failed, 1, "one that fails doesn't stop the rest");
  assert.ok(done.includes(ids[0].keycloak_sub));
  assert.equal(done.includes(staff.keycloak_sub), false);
  old.up = true;
  assert.equal((await ha.closeHomeAccountPages({ kc: old })).failed, 0);
  assert.ok(done.includes(ids[1].keycloak_sub), "tried again");
  assert.equal((await one(`select display_name from account where id = $1`, [ids[0].id])).display_name, "Robin");
});

// --- no leaderboards, rankings or sharing (rule 5) -----------------------------------------------

test("a home account has no leaderboard, ranking or sharing settings, for the parent or the pupil", async () => {
  const b = browser();
  const { login } = await parentTo(b, null);
  const kid = await one(`select a.home_parent_account_id as parent, p.group_id from account a join person p on p.account_id = a.id where a.username = $1`, [login]);
  const c = browser();
  const csrf = await c.signIn(kid.parent);
  const page = await c.get(`/account/children/${kid.group_id}`);
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.html, /leaderboard|ranking/i);
  assert.equal((await c.post(`/account/children/${kid.group_id}/settings`, { csrf, on: "leaderboards" })).status, 404);
  assert.equal((await c.get("/account/privacy")).status, 404);
  assert.deepEqual(ha.HOME_PRIVACY, { leaderboards: false, rankings: false, sharing: false });
});

// --- the parent ends their permission (rule 10) ----------------------------------------------------

test("a parent ends their permission: the child's sign-in stops at once, the data goes 90 days later, never sooner", async () => {
  const b = browser();
  const { login, email } = await parentTo(b, null);
  const kid = await one(`select a.*, p.group_id, p.id as person_id from account a join person p on p.account_id = a.id where a.username = $1`, [login]);
  const kidBrowser = browser();
  await kidBrowser.signIn(kid.id);
  assert.notEqual((await kidBrowser.get("/account")).to, null);

  const c = browser();
  const csrf = await c.signIn(kid.home_parent_account_id);
  assert.match((await c.get(`/account/children/${kid.group_id}`)).html, /End my permission/);
  const ask = await c.get(`/account/children/${kid.group_id}/end`);
  assert.match(ask.html, /You can't undo this/);
  assert.equal((await one(`select status from account where id = $1`, [kid.id])).status, "active", "looking changes nothing");
  assert.equal((await c.post(`/account/children/${kid.group_id}/end`, { csrf: "wrong" })).status, 403);

  const other = browser();
  const parent2 = await one(`insert into account (keycloak_sub, email, email_verified_at) values ($1,$2, now()) returning id`, [randomUUID(), mailOf()]);
  const csrf2 = await other.signIn(parent2.id);
  assert.equal((await other.get(`/account/children/${kid.group_id}/end`)).status, 404);
  assert.equal((await other.post(`/account/children/${kid.group_id}/end`, { csrf: csrf2 })).status, 404);

  // If Keycloak can't be reached, nothing is half done.
  kc.down = true;
  assert.equal((await c.post(`/account/children/${kid.group_id}/end`, { csrf })).status, 500);
  assert.equal((await one(`select status from account where id = $1`, [kid.id])).status, "active");
  kc.down = false;

  mails = [];
  assert.equal((await c.post(`/account/children/${kid.group_id}/end`, { csrf })).to, "/account?done=home_ended");
  assert.equal(kc.users.get(kid.keycloak_sub).enabled, false);
  assert.ok(kc.endedUsers.includes(kid.keycloak_sub));
  assert.equal((await one(`select status from account where id = $1`, [kid.id])).status, "suspended");
  assert.match((await kidBrowser.get("/account")).to, /sign-in/, "signed out of UMS too");
  assert.equal(mails[0].to, email);
  assert.match(mails[0].text, /We delete the account and its data on \d{4}-\d\d-\d\d/);
  assert.ok((await one(`select ended_at from parent_acceptance where pupil_person_id = $1`, [kid.person_id])).ended_at);
  assert.equal((await ha.homeChildren(pool, kid.home_parent_account_id)).length, 0);
  assert.equal((await one(`select count(*)::int as n from audit_log where action = 'home.end_permission' and target_id = $1`, [kid.id])).n, 1);
  assert.equal((await appChanges(pool, appCode, { limit: 1000 })).changes.at(-1).change, "archived", "the apps are told");

  const account = await c.get("/account?done=home_ended");
  assert.match(account.html, /you ended your permission\. Deleted on/);
  assert.equal((await c.get(`/account/children/${kid.group_id}/data.json`)).status, 200, "the parent can still download the data");
  assert.equal((await c.post(`/account/children/${kid.group_id}/password`, { csrf, password: "x-new-pass-1", password2: "x-new-pass-1" })).status, 404);

  const day = 86_400_000, ended = new Date((await one(`select home_ended_at from "group" where id = $1`, [kid.group_id])).home_ended_at).getTime();
  const gone = [];
  assert.equal((await ha.runEndedHomes({ now: new Date(ended + 89 * day) })).deleted.includes(kid.group_id), false);
  assert.ok(await one(`select 1 from account where id = $1`, [kid.id]));
  assert.ok((await ha.runEndedHomes({ now: new Date(ended + 90 * day + 1000), deleteLogin: async (s) => gone.push(s) })).deleted.includes(kid.group_id));
  assert.equal(await one(`select 1 from account where id = $1`, [kid.id]), undefined);
  assert.equal(await one(`select 1 from "group" where id = $1`, [kid.group_id]), undefined);
  assert.deepEqual(gone.includes(kid.keycloak_sub), true);
  assert.ok(await one(`select 1 from account where id = $1`, [kid.home_parent_account_id]), "the parent's own account stays");
  const last = (await appChanges(pool, appCode, { limit: 1000 })).changes.at(-1);
  assert.deepEqual([last.change, last.reason], ["removed", "parent_ended_permission"]);
});

test("ending permission stops a paid plan; when Paddle can't be reached it still ends, and the parent is told", async () => {
  for (const [works, plan] of [[true, "cancelled"], [false, "not_cancelled"]]) {
    const b = browser();
    const { login } = await parentTo(b, null);
    const kid = await one(`select a.home_parent_account_id as parent, a.id, p.group_id from account a join person p on p.account_id = a.id where a.username = $1`, [login]);
    await pool.query(`update subscription set status = 'cancelled' where group_id = $1`, [kid.group_id]);
    await pool.query(`insert into subscription (group_id, plan_code, status, source, starts_at, paddle_subscription_id) values ($1,'pro','active','paddle', now(), $2)`, [kid.group_id, `sub_${kid.id}`]);
    const asked = [];
    const r = await ha.endHomeChild({ parentAccountId: kid.parent, groupId: kid.group_id, cancelPlan: async (id) => { asked.push(id); if (!works) throw new Error("paddle is down"); } });
    assert.deepEqual(asked, [`sub_${kid.id}`]);
    assert.equal(r.plan, plan);
    assert.equal((await one(`select status from account where id = $1`, [kid.id])).status, "suspended");
  }
});

test("the pupil notice says why and when we email a pupil", () => {
  const text = pn.notice("ks3-5").source;
  for (const why of [/reset your password/, /security problem/, /haven't used/, /important change/, /something you asked us/]) assert.match(text, why);
  assert.match(pn.notice("ks2").source, /a grown-up at home made your account, we delete your work/);
});
