// GDPR day 2 (Leroy, Dec 20 2026), rules 17 and 24: Pwned Passwords refusals
// in plain words, canary keys and logins (src/canary.js), and the platform
// admin sign-in rules (src/adminlogin.js: a one-time code, a separate login).
import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { config } = await import("../src/config.js");
const { web } = await import("../src/web.js");
const { siteAdmin } = await import("../src/siteadmin.js");
const { _setAdminKeycloak } = await import("../src/admin.js");
const { createWebSession, readWebSession } = await import("../src/websession.js");
const { passwordRefusal } = await import("../src/keycloak.js");
const canary = await import("../src/canary.js");
const { adminLoginProblem, usedTwoStep } = await import("../src/adminlogin.js");

let base, server, n = 0;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];

before(async () => {
  await migrate({ log: () => {} });
  // Each run starts with no canaries, as a new installation does.
  await pool.query(`delete from revoked_key; delete from blocked_login; delete from api_key;`);
  _setAdminKeycloak({ loginDetails: async () => { throw new Error("no keycloak in this test"); } });
  const app = express();
  app.use(canary.checkKeys);
  app.use(web);
  app.use(siteAdmin);
  app.get("/v1/ping", (_req, res) => res.json({ ok: true }));
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.code ?? "internal", message: err.message }));
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { _setAdminKeycloak(null); server?.close(); await pool.end(); });
afterEach(() => { config.admin.twoStep = false; config.admin.separateLogin = false; });

const siteAdminAccount = () => one(`insert into account (keycloak_sub, email, is_platform_admin) values ($1,$2,true) returning *`,
  [randomUUID(), `sec${++n}-${Date.now()}@example.test`]);
async function session(acc, twoStep = false) {
  let cookie;
  await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId: acc.id, twoStep });
  return cookie;
}
const lastCanaryAudit = () => one(`select * from audit_log where action = 'canary.tripped' order by id desc limit 1`);

// --- Pwned Passwords --------------------------------------------------------------

test("Keycloak's password policy refusals come back in plain words", () => {
  assert.match(passwordRefusal(JSON.stringify({ error: "invalidPasswordPwnedMessage", error_description: "x" })), /appeared in a data breach/);
  assert.match(passwordRefusal(JSON.stringify({ errorMessage: "invalidPasswordPwnedMessage" })), /data breach/);
  assert.match(passwordRefusal(JSON.stringify({ error: "invalidPasswordNotUsernameMessage" })), /can't be your username/);
  assert.match(passwordRefusal(JSON.stringify({ error: "invalidPasswordMinLengthMessage" })), /at least 8/);
  assert.equal(passwordRefusal(JSON.stringify({ error: "unknown_error" })), null);
  assert.equal(passwordRefusal("not json"), null);
});

// --- canaries ---------------------------------------------------------------------

test("planting makes one bait key and one bait login, and running it again adds nothing", async () => {
  const made = await tx((db) => canary.plant(db, { email: `ops-${n}@example.test` }));
  assert.deepEqual(made, ["bait key in api_key", "bait login"]);
  assert.deepEqual(await tx((db) => canary.plant(db)), []);
  const key = (await one(`select key from api_key`)).key;
  assert.match(key, /^ums_sk_live_[0-9A-Za-z]{32}$/);
  // The bait login has no school, so it is in no roster, list of pupils or export.
  const login = await one(`select a.* from blocked_login b join account a on a.keycloak_sub = b.keycloak_sub`);
  assert.equal((await one(`select count(*)::int as c from person where account_id = $1`, [login.id])).c, 0);
  const list = await canary.list(pool);
  assert.deepEqual(list.map((c) => [c.kind, c.seen_count]), [["key", 0], ["login", 0]]);
});

test("using the bait key on any API is refused and raises the alert; other keys pass", async () => {
  const key = (await one(`select key from api_key`)).key;
  let r = await fetch(`${base}/v1/ping`, { headers: { authorization: `Bearer ${key}` } });
  assert.equal(r.status, 401);
  assert.equal((await r.json()).error, "bad_token");
  const a = await lastCanaryAudit();
  assert.equal(a.outcome, "refused");
  assert.equal(a.target_type, "key");
  assert.equal(a.after.where, "GET /v1/ping");
  assert.match(a.after.ip, /127\.0\.0\.1$|^::1$/, "the address is kept for a key too");
  assert.equal((await one(`select seen_count from revoked_key where label like 'api_key:%'`)).seen_count, 1);
  // As an x-api-key header too.
  r = await fetch(`${base}/v1/ping`, { headers: { "x-api-key": key } });
  assert.equal(r.status, 401);
  // Anything else goes on to the route.
  r = await fetch(`${base}/v1/ping`, { headers: { authorization: "Bearer some-other-token" } });
  assert.equal(r.status, 200);
});

test("a decoy key planted elsewhere works the same, and is shown only once", async () => {
  const key = await tx((db) => canary.addKey(db, "decoy: /opt/dino-ums/deploy/.env.old"));
  assert.equal((await one(`select count(*)::int as c from revoked_key where label = 'decoy: /opt/dino-ums/deploy/.env.old'`)).c, 1);
  assert.equal((await one(`select count(*)::int as c from api_key where key = $1`, [key])).c, 0);
  assert.equal((await fetch(`${base}/v1/ping`, { headers: { authorization: `Bearer ${key}` } })).status, 401);
});

test("signing in as the bait login is refused and raises the alert", async () => {
  const sub = (await one(`select keycloak_sub from blocked_login`)).keycloak_sub;
  await assert.rejects(canary.checkLogin(sub, "test sign-in", "203.0.113.9"), { status: 403, code: "account_not_active" });
  const a = await lastCanaryAudit();
  assert.equal(a.target_type, "login");
  assert.deepEqual([a.after.where, a.after.ip], ["test sign-in", "203.0.113.9"]);
  await canary.checkLogin(randomUUID(), "someone else"); // no throw
});

test("a used canary is one alert an hour, tried again until a channel takes it, without the address it came from", async () => {
  const { sendAlerts } = await import("../src/alerts.js");
  const mails = [], pushes = [];
  let up = false;
  const take = (list) => async (m) => { if (!up) throw new Error("down"); list.push(m); return true; };
  const how = { to: "alerts@example.test", url: "", ntfyOn: true, ntfy: take(pushes), sendMail: take(mails) };
  up = true; while (await sendAlerts(pool, how)); up = false; mails.length = pushes.length = 0; // what earlier tests left
  const use = () => canary.trip({ kind: "key", label: "ntfy test", where: "GET /v1/ping", ip: "203.0.113.9" });
  for (let i = 0; i < 3; i++) await use();
  assert.equal(await sendAlerts(pool, how), 0, "both channels fail: not counted as sent");
  up = true;
  assert.equal(await sendAlerts(pool, { ...how, ntfy: async () => { throw new Error("down"); } }), 1, "tried again; one channel is enough");
  assert.equal(await sendAlerts(pool, how), 0, "and not sent again when the other is back");
  await use();
  assert.equal(await sendAlerts(pool, how), 0, "quiet for an hour after that");
  assert.deepEqual([mails.length, pushes.length], [1, 0]);

  await canary.trip({ kind: "key", label: "another", where: "GET /v1/ping", ip: "203.0.113.9" });
  assert.equal(await sendAlerts(pool, how), 1, "another canary is its own alert");
  assert.equal(pushes[0].priority, 5);
  assert.match(pushes[0].message, /canary\.tripped \(refused\): .*\(another\)/);
  for (const m of [...pushes, ...mails]) assert.doesNotMatch(JSON.stringify(m), /203\.0\.113\.9|v1\/ping/);
  assert.match(mails[0].text, /\/admin\/installation#canaries/);
  const kept = (await pool.query(`select after->>'ip' as ip from audit_log where action = 'canary.tripped' and after->>'label' = 'ntfy test'`)).rows;
  assert.deepEqual(kept.map((r) => r.ip), Array(4).fill("203.0.113.9"), "the audit log keeps it each time");
});

test("site admin's Installation page says when alerts have nowhere to go, and where they go", async () => {
  const { config } = await import("../src/config.js");
  const page = async () => (await fetch(`${base}/admin/installation`, { headers: { cookie: await session(await siteAdminAccount()) } })).text();
  assert.match(await page(), /Alerts have nowhere to go/);
  const was = config.alerts.ntfy;
  config.alerts.ntfy = { url: "https://ntfy.example.test", topic: "ums", token: "tk_x" };
  try {
    const html = await page();
    assert.match(html, /Alerts go to: <strong>ntfy<\/strong>/);
    assert.doesNotMatch(html, /nowhere to go/);
  } finally { config.alerts.ntfy = was; }
});

test("site admin's Installation page lists the canaries and whether they were used", async () => {
  const html = await (await fetch(`${base}/admin/installation`, { headers: { cookie: await session(await siteAdminAccount()) } })).text();
  assert.match(html, /<h2 id="canaries">Canaries<\/h2>/);
  assert.match(html, /<td>api_key: Reporting export \(legacy\)<\/td><td>[^<]+<\/td><td><strong>2 times/);
  assert.doesNotMatch(html, /ums_sk_live_/);
  assert.match(html, /<td>ntfy test<\/td><td>GET \/v1\/ping<\/td><td>203\.0\.113\.9<\/td>/, "the address is shown here, where the alerts point");
});

// --- platform admin sign-in ----------------------------------------------------------------

test("a one-time code shows in the token's amr", () => {
  assert.equal(usedTwoStep({ amr: ["otp"] }), true);
  assert.equal(usedTwoStep({ amr: ["hwk"] }), true);
  assert.equal(usedTwoStep({ amr: [] }), false);
  assert.equal(usedTwoStep({}), false);
});

test("a web session remembers whether its sign-in used a one-time code", async () => {
  const acc = await siteAdminAccount();
  for (const twoStep of [false, true]) {
    const cookie = await session(acc, twoStep);
    assert.equal((await readWebSession(pool, { headers: { cookie } })).twoStep, twoStep);
  }
});

test("with the one-time code rule on, site admin refuses a password-only sign-in", async () => {
  const acc = await siteAdminAccount();
  config.admin.twoStep = true;
  let r = await fetch(`${base}/admin/installation`, { headers: { cookie: await session(acc, false) } });
  assert.equal(r.status, 403);
  assert.match(await r.text(), /one-time code from your authenticator app/);
  r = await fetch(`${base}/admin/installation`, { headers: { cookie: await session(acc, true) } });
  assert.equal(r.status, 200);
  assert.match(await r.text(), /<dt>This sign-in<\/dt><dd>With a one-time code<\/dd>/);
  const a = await one(`select * from audit_log where action = 'admin.auth' and actor_account_id = $1 order by id desc limit 1`, [acc.id]);
  assert.equal(a.after.reason, "two_step_required");
});

test("with the separate login rule on, a platform admin who is in a school is refused", async () => {
  const acc = await siteAdminAccount();
  assert.equal(await adminLoginProblem(pool, acc, { twoStep: true }), null); // off: fine
  config.admin.separateLogin = true;
  assert.equal(await adminLoginProblem(pool, acc, { twoStep: false }), null); // in no school: fine
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'SA') returning id`, [`Sec ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code) values ($1,$2,$3,'SA') returning id`, [g, `Sec ${n}`, `sec-${n}-${Date.now()}`]);
  const p = await one(`insert into person (account_id, group_id, given_name) values ($1,$2,'Ada') returning id`, [acc.id, g]);
  await pool.query(`insert into membership (person_id, school_id, role, status, started_at) values ($1,$2,'teacher','active',now())`, [p.id, s.id]);
  assert.equal((await adminLoginProblem(pool, acc, { twoStep: true }))?.code, "separate_admin_login");
  const r = await fetch(`${base}/admin/installation`, { headers: { cookie: await session(acc, true) } });
  assert.equal(r.status, 403);
  assert.match(await r.text(), /separate admin login/);
});
