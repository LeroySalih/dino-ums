// Warning signs in the audit log, alerts and the heartbeat (GDPR day 4,
// design rule 15), and the sign-in that opens an export link (rule 14).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const al = await import("../src/alerts.js");
const { audit } = await import("../src/people.js");

const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
let n = 0;
const account = async ({ days = 30, admin = false } = {}) => (await one(
  `insert into account (keycloak_sub, email, created_at, is_platform_admin) values ($1,$2, now() - make_interval(days => $3), $4) returning id`,
  [randomUUID(), `al${++n}-${Date.now()}@example.test`, days, admin])).id;
const group = async () => (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'SA') returning id`, [`Al ${++n}`])).id;
const last = (action) => one(`select flag, flag_reason, alerted_at from audit_log where action = $1 order by id desc limit 1`, [action]);

before(async () => { await migrate({ log: () => {} }); });
after(async () => { await pool.end(); });

test("bulk exports are flagged; high when an account is under 7 days old", async () => {
  const g = await group();
  assert.deepEqual(await audit(pool, { actorAccount: await account(), groupId: g, action: "export.request" }), { flag: "warn", reason: "bulk export asked for" });
  assert.deepEqual(await audit(pool, { actorAccount: await account(), groupId: g, action: "export.download" }), { flag: "warn", reason: "bulk export downloaded" });
  const f = await audit(pool, { actorAccount: await account({ days: 2 }), groupId: await group(), action: "export.school_request" });
  assert.deepEqual(f, { flag: "high", reason: "bulk export asked for: account under 7 days old" });
  assert.equal((await last("export.school_request")).flag, "high", "the row carries the flag");
  assert.equal(await audit(pool, { actorAccount: await account(), groupId: g, action: "export.self" }), null, "own data is not a bulk export");
  assert.equal(await audit(pool, { actorAccount: await account({ days: 1 }), groupId: g, action: "export.request", outcome: "refused" }), null);
});

test("unusual volume: a 4th export in 24 hours by one account, a 6th in one school", async () => {
  const me = await account(), g = await group();
  for (let i = 0; i < 3; i++) assert.equal((await audit(pool, { actorAccount: me, groupId: g, action: "export.request" })).flag, "warn");
  assert.equal((await audit(pool, { actorAccount: me, groupId: g, action: "export.download" })).flag, "warn", "downloads are counted apart from requests");
  assert.deepEqual(await audit(pool, { actorAccount: me, groupId: g, action: "export.request" }),
    { flag: "high", reason: "bulk export asked for: 4 bulk exports by one account in 24 hours" });
  await pool.query(`update audit_log set occurred_at = now() - interval '25 hours' where actor_account_id = $1`, [me]);
  assert.equal((await audit(pool, { actorAccount: me, groupId: await group(), action: "export.request" })).flag, "warn", "older ones don't count");

  const g2 = await group();
  for (let i = 0; i < 5; i++) assert.equal((await audit(pool, { actorAccount: await account(), groupId: g2, action: "export.download" })).flag, "warn");
  assert.match((await audit(pool, { actorAccount: await account(), groupId: g2, action: "export.download" })).reason, /6 bulk exports in one school in 24 hours/);
});

test("people read across several schools in an hour; refused site admin; mass changes; deletions; rules off", async () => {
  const me = await account({ admin: true });
  assert.equal(await audit(pool, { actorAccount: me, groupId: await group(), action: "admin.read.people" }), null);
  assert.equal(await audit(pool, { actorAccount: me, groupId: await group(), action: "admin.read.person" }), null);
  assert.deepEqual(await audit(pool, { actorAccount: me, groupId: await group(), action: "admin.read.people" }), { flag: "warn", reason: "people read in 3 schools within an hour" });

  assert.equal((await audit(pool, { actorAccount: await account(), action: "admin.auth", outcome: "refused" })).flag, "warn");
  assert.equal(await audit(pool, { actorAccount: await account(), action: "admin.class.import_members", after: { added: 24 } }), null);
  assert.deepEqual(await audit(pool, { actorAccount: await account(), action: "admin.class.import_members", after: { added: 25 } }), { flag: "warn", reason: "mass change: 25 in one action" });
  assert.equal((await audit(pool, { action: "test_school.reset", after: { counts: { people: 450 } } })).flag, "high", "counts nested one level");
  assert.deepEqual(await audit(pool, { action: "retention.delete", after: { people: 3 } }), { flag: "high", reason: "school data deleted" });
  assert.equal((await audit(pool, { action: "cleanup.schools_only" })).flag, "high");
  assert.deepEqual(await audit(pool, { action: "access.mode", after: { mode: "off" } }), { flag: "high", reason: "pupil data rules switched off" });
  assert.equal(await audit(pool, { action: "access.mode", after: { mode: "on" } }), null);
  assert.equal((await audit(pool, { action: "canary.tripped", outcome: "refused" })).flag, "high");
  assert.ok((await last("canary.tripped")).alerted_at === null, "sent by the alert sender");
  await audit(pool, { action: "canary.tripped", outcome: "refused", alerted: true });
  assert.ok((await last("canary.tripped")).alerted_at, "already emailed by the canary itself: not sent twice");
  assert.equal(await audit(pool, { action: "class.create", after: { classes: true } }), null, "a yes/no is not a count");
});

test("a UMS sign-in from a new address is flagged (high for a site admin); the first one is not", async () => {
  const me = await account();
  const signIn = (who, ip) => audit(pool, { actorAccount: who, action: "account.sign_in", ip });
  assert.equal(await signIn(me, "10.0.0.1"), null, "nothing to compare with yet");
  assert.equal(await signIn(me, "10.0.0.1"), null);
  assert.deepEqual(await signIn(me, "10.0.0.2"), { flag: "warn", reason: "sign-in from a new address" });
  const boss = await account({ admin: true });
  await signIn(boss, "10.0.0.1");
  assert.deepEqual(await signIn(boss, "192.0.2.7"), { flag: "high", reason: "site admin sign-in from a new address" });
  assert.equal((await one(`select host(ip) as ip from audit_log where actor_account_id = $1 order by id desc limit 1`, [boss])).ip, "192.0.2.7");
});

test("high flags are sent at once, by email and webhook, ids only, and only once", async () => {
  await al.sendAlerts(pool, { to: "", url: "" }); // clear what earlier tests left
  const g = await group();
  const me = await account({ days: 1 });
  await audit(pool, { actorAccount: me, groupId: g, action: "export.download", targetType: "data_export", targetId: randomUUID() });
  await audit(pool, { actorAccount: await account(), groupId: g, action: "export.request" }); // warn: not sent

  const mails = [], posts = [];
  const sent = await al.sendAlerts(pool, { to: "alerts@example.test", url: "https://hooks.example.test/ums",
    sendMail: async (m) => { mails.push(m); return true; }, webhook: async (url, body) => { posts.push({ url, body }); return true; } });
  assert.equal(sent, 1);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, "alerts@example.test");
  assert.match(mails[0].subject, /UMS alert: bulk export downloaded: account under 7 days old/);
  assert.match(mails[0].text, new RegExp(`group ${g}`));
  assert.match(mails[0].text, /admin\/audit\?flag=high/);
  assert.doesNotMatch(mails[0].text, /@example\.test/, "no addresses in alerts");
  assert.equal(posts[0].body.events.length, 1);
  assert.equal(posts[0].body.events[0].actor_account_id, me);
  assert.ok((await last("export.download")).alerted_at, "marked as sent");
  assert.equal(await al.sendAlerts(pool, { to: "alerts@example.test", sendMail: async (m) => { mails.push(m); return true; } }), 0, "not sent twice");

  // Every channel fails: kept for the next run.
  await audit(pool, { action: "cleanup.schools_only" });
  assert.equal(await al.sendAlerts(pool, { to: "alerts@example.test", url: "", sendMail: async () => { throw new Error("smtp down"); } }), 0);
  assert.equal((await last("cleanup.schools_only")).alerted_at, null);
  assert.equal(await al.sendAlerts(pool, { to: "", url: "https://hooks.example.test/ums", webhook: async () => true }), 1);
});

test("heartbeat: hourly rows, /health-style status, and a gap of 24 hours is a high alert", async () => {
  const ok = await al.beat(pool);
  assert.equal(ok.silent, false);
  const st = await al.heartbeatStatus(pool);
  assert.equal(st.ok, true);
  assert.ok(st.quiet_hours < 0.1);
  assert.equal((await last("system.heartbeat")).flag, null);

  // Pretend the log stopped 30 hours ago (in a transaction that is rolled back).
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query(`update audit_log set occurred_at = occurred_at - interval '30 hours'`);
    assert.equal((await al.heartbeatStatus(c)).ok, false);
    const r = await al.beat(c);
    assert.equal(r.silent, true);
    const row = (await c.query(`select flag, flag_reason from audit_log where action = 'system.heartbeat' order by id desc limit 1`)).rows[0];
    assert.equal(row.flag, "high");
    assert.match(row.flag_reason, /audit log was silent for 30 hours/);
  } finally {
    await c.query("rollback");
    c.release();
  }
});

// --- the sign-in that opens an export link -------------------------------------------------

const { web } = await import("../src/web.js");
let base, server;
before(async () => {
  const app = express();
  app.use(web);
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

test("/account/confirm signs in through ums-export: fresh password and authenticator code, then back", async () => {
  const r = await fetch(`${base}/account/confirm?next=${encodeURIComponent("/export/abcdefghijklmnopqrstuvwx")}`, { redirect: "manual" });
  assert.equal(r.status, 303);
  const to = new URL(r.headers.get("location"));
  assert.match(to.pathname, /\/realms\/[^/]+\/protocol\/openid-connect\/auth$/);
  assert.equal(to.searchParams.get("client_id"), "ums-export");
  assert.equal(to.searchParams.get("prompt"), "login");
  assert.equal(to.searchParams.get("max_age"), "0");
  assert.equal(to.searchParams.get("code_challenge_method"), "S256");
  const s = await one(`select kind, next_path from signup_session where id = $1`, [to.searchParams.get("state")]);
  assert.deepEqual(s, { kind: "web_mfa", next_path: "/export/abcdefghijklmnopqrstuvwx" });
  // The everyday sign-in is unchanged.
  const plain = new URL((await fetch(`${base}/account/sign-in`, { redirect: "manual" })).headers.get("location"));
  assert.equal(plain.searchParams.get("client_id"), "ums-signup");
  assert.equal(plain.searchParams.get("max_age"), null);
});
