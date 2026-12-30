// Warning signs in the audit log, alerts and the heartbeat (GDPR day 4,
// design rule 15), and the sign-in that opens an export link (rule 14).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

import { changeAuditLog } from "./unlocked.js";
const { pool, tx } = await import("../src/db.js");
const { owner } = await import("./logins.js");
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

/** Clears what earlier tests left: every alert waiting is taken by a channel. */
const clear = async () => { while (await al.sendAlerts(pool, { to: "", url: "", ntfyOn: true, ntfy: async () => true })); };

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

test("a second bulk export from one school in 24 hours is high, whoever asks (design rules 14 and 15)", async () => {
  const g = await group(), [a, b] = [randomUUID(), randomUUID()];
  const ex = async (school_id, action = "export.request", who = null) => audit(pool, { actorAccount: who ?? await account(), groupId: g, action, after: { school_id } });
  assert.equal((await ex(a)).flag, "warn", "the first");
  assert.equal((await ex(a, "export.download")).flag, "warn", "downloading that one is not a second export");
  assert.deepEqual(await ex(a, "export.school_request"), { flag: "high", reason: "bulk export asked for: 2 bulk exports from one school in 24 hours" });
  assert.deepEqual(await ex(a, "export.download"), { flag: "high", reason: "bulk export downloaded: 2 bulk exports from one school in 24 hours" });
  assert.equal((await ex(b)).flag, "warn", "another school in the same group has its own count");
  await changeAuditLog(`update audit_log set occurred_at = now() - interval '25 hours' where group_id = $1`, [g]);
  assert.equal((await ex(a)).flag, "warn", "older ones don't count");

  // Rows from before the school was kept count for the whole group.
  const g2 = await group();
  await audit(pool, { actorAccount: await account(), groupId: g2, action: "export.request" });
  assert.equal((await audit(pool, { actorAccount: await account(), groupId: g2, action: "export.request", after: { school_id: a } })).flag, "high");
});

test("two exports from one school at the same moment: the second is still high", async () => {
  const g = await group(), school_id = randomUUID(), [one_, two] = [await account(), await account()];
  let second;
  const first = await tx(async (db) => {
    const f = await audit(db, { actorAccount: one_, groupId: g, action: "export.request", after: { school_id } });
    second = tx((db2) => audit(db2, { actorAccount: two, groupId: g, action: "export.request", after: { school_id } }));
    await new Promise((r) => setTimeout(r, 200)); // the second has started before the first is saved
    return f;
  });
  assert.deepEqual([first.flag, (await second).flag], ["warn", "high"]);
});

test("a 4th export in 24 hours by one account is high, even from different schools", async () => {
  const me = await account();
  for (let i = 0; i < 3; i++) assert.equal((await audit(pool, { actorAccount: me, groupId: await group(), action: "export.request" })).flag, "warn");
  assert.deepEqual(await audit(pool, { actorAccount: me, groupId: await group(), action: "export.request" }),
    { flag: "high", reason: "bulk export asked for: 4 bulk exports by one account in 24 hours" });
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
  assert.equal((await audit(pool, { action: "access.mode", after: { mode: "on" } })).flag, "warn");
  assert.equal((await audit(pool, { action: "canary.tripped", outcome: "refused" })).flag, "high");
  assert.ok((await last("canary.tripped")).alerted_at === null, "sent by the alert sender");
  await audit(pool, { action: "canary.tripped", outcome: "refused", alerted: true });
  assert.ok((await last("canary.tripped")).alerted_at, "one the canary marked as quiet (src/canary.js) isn't sent");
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
  await clear();
  const g = await group();
  const me = await account({ days: 1 });
  await audit(pool, { actorAccount: me, groupId: g, action: "export.download", targetType: "data_export", targetId: randomUUID() });
  await audit(pool, { actorAccount: await account(), groupId: await group(), action: "export.request" }); // warn: not sent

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

// A pretend ntfy server: keeps what it is sent, and wants the right token.
const { createServer } = await import("node:http");
async function fakeNtfy(t) {
  const got = [];
  const srv = createServer((req, res) => {
    let b = "";
    req.on("data", (d) => { b += d; }).on("end", () => {
      const ok = req.headers.authorization === "Bearer tk_test";
      if (ok) got.push({ path: req.url, bytes: Buffer.byteLength(b), ...JSON.parse(b) });
      res.writeHead(ok ? 200 : 403).end("{}");
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());
  return { got, settings: { url: `http://127.0.0.1:${srv.address().port}`, topic: "ums-test", token: "tk_test" } };
}
const NONE = { to: "", url: "", ntfyOn: false };

test("ntfy: off unless server, topic and token are all set; never the public server or plain http", () => {
  const good = { url: "https://ntfy.example.test", topic: "ums", token: "tk_x" };
  assert.deepEqual(al.ntfyStatus({ url: "", topic: "", token: "" }), { on: false, problem: null });
  assert.deepEqual(al.ntfyStatus(good), { on: true, problem: null });
  assert.match(al.ntfyStatus({ ...good, token: "" }).problem, /UMS_NTFY_TOKEN not set/);
  assert.match(al.ntfyStatus({ ...good, url: "https://ntfy.sh" }).problem, /public ntfy server/);
  assert.match(al.ntfyStatus({ ...good, url: "http://ntfy.example.test" }).problem, /https/);
  assert.match(al.ntfyStatus({ ...good, url: "nonsense" }).problem, /not a web address/);
  assert.equal(al.ntfyStatus({ ...good, url: "http://ntfy" }).on, true, "a container on the same machine");
});

test("high flags and the heartbeat gap reach ntfy with the token, ids only, and fit in one message", async (t) => {
  await clear();
  const { got, settings } = await fakeNtfy(t);
  const ntfy = (m) => al.postNtfy(m, settings);
  const g = await group(), me = await account({ days: 1 });
  await audit(pool, { actorAccount: me, groupId: g, action: "export.download", targetType: "data_export", targetId: randomUUID() });
  assert.equal(await al.sendAlerts(pool, { ...NONE, ntfyOn: true, ntfy }), 1);
  assert.equal(got.length, 1);
  assert.equal(got[0].path, "/");
  assert.equal(got[0].topic, "ums-test");
  assert.equal(got[0].priority, 4);
  assert.match(got[0].title, /^UMS alert: bulk export downloaded/);
  assert.match(got[0].message, new RegExp(`group ${g}; by account ${me}`));
  assert.match(got[0].click, /\/admin\/audit\?flag=high$/);
  assert.doesNotMatch(JSON.stringify(got[0]), /@/, "no addresses");
  assert.ok((await last("export.download")).alerted_at);

  // The row beat() writes after a gap (its own test is below).
  await audit(pool, { action: "system.heartbeat", flag: "high", flagReason: "no heartbeat for 45 minutes" });
  await al.sendAlerts(pool, { ...NONE, ntfyOn: true, ntfy });
  assert.match(got[1].title, /no heartbeat for 45 minutes/);

  for (let i = 0; i < 20; i++) await audit(pool, { actorAccount: me, groupId: g, action: "export.download", targetType: "data_export", targetId: randomUUID() });
  assert.equal(await al.sendAlerts(pool, { ...NONE, ntfyOn: true, ntfy }), 20);
  assert.match(got[2].message, /\.\.\.and 12 more$/);
  assert.ok(got[2].bytes < 4096, `${got[2].bytes} bytes`);
});

test("ntfy failing: another channel still sends; alone, the alert is kept for the next run", async (t) => {
  const { got, settings } = await fakeNtfy(t);
  const bad = (m) => al.postNtfy(m, { ...settings, token: "tk_wrong" });
  await audit(pool, { action: "cleanup.schools_only" });
  assert.equal(await al.sendAlerts(pool, { ...NONE, ntfyOn: true, ntfy: bad }), 0);
  assert.equal((await last("cleanup.schools_only")).alerted_at, null);
  assert.equal(got.length, 0);
  assert.equal(await al.sendAlerts(pool, { ...NONE, to: "alerts@example.test", sendMail: async () => true, ntfyOn: true, ntfy: bad }), 1);
});

test("no channel set up: alerts wait, are in the server log once, and go when there is one", async () => {
  await clear();
  await audit(pool, { action: "cleanup.schools_only" });
  const logged = [], was = console.error;
  console.error = (...a) => logged.push(a.join(" "));
  try {
    assert.equal(await al.sendAlerts(pool, NONE), 0);
    assert.equal(await al.sendAlerts(pool, NONE), 0);
    assert.equal(await al.sendAlerts(pool, { ...NONE, to: "alerts@example.test" }), 0, "an email address without a mail server is no channel");
  } finally { console.error = was; }
  assert.equal(logged.filter((l) => /nowhere to send it: .*cleanup\.schools_only/.test(l)).length, 1, logged.join("\n"));
  assert.equal((await last("cleanup.schools_only")).alerted_at, null, "not counted as sent");
  assert.equal((await al.alertChannels(pool)).waiting, 1);
  assert.equal(await al.sendAlerts(pool, { ...NONE, ntfyOn: true, ntfy: async () => true }), 1);
  assert.equal((await al.alertChannels(pool)).waiting, 0);
});

test("a new school signing up is sent at normal priority with its id and page, not flagged; high ones lead", async () => {
  const school = randomUUID(), sent = [], mails = [];
  const opts = { ...NONE, to: "alerts@example.test", sendMail: async (m) => { mails.push(m); return true; }, ntfyOn: true, ntfy: async (m) => { sent.push(m); return true; } };
  const signUp = () => audit(pool, { actorAccount: null, groupId: null, action: "signup.school", targetType: "school", targetId: school, after: { domain: "westfield.example" } });
  assert.equal(await signUp(), null, "not a warning sign");
  assert.equal(await al.sendAlerts(pool, opts), 1);
  assert.equal(sent[0].title, "UMS: a new school signed up and waits for your check");
  assert.equal(sent[0].priority, 3);
  assert.ok(sent[0].click.endsWith(`/admin/schools/${school}`));
  assert.match(sent[0].message, new RegExp(school));
  assert.doesNotMatch(sent[0].message, /westfield/);
  assert.match(mails[0].text, /has 1 new school to tell you about/);
  assert.equal(await al.sendAlerts(pool, opts), 0, "once");

  await signUp();
  await audit(pool, { action: "cleanup.schools_only" });
  assert.equal(await al.sendAlerts(pool, opts), 2);
  assert.equal(sent[1].title, "UMS alert: school data deleted (+1 more)");
  assert.equal(sent[1].priority, 4);
});

test("the test alert tries every channel that is set up and says which worked", async (t) => {
  const { got, settings } = await fakeNtfy(t);
  const none = { to: "", url: "", ntfySettings: { url: "", topic: "", token: "" } };
  assert.deepEqual(await al.sendTest(none), []);
  assert.deepEqual(await al.sendTest({ ...none, ntfySettings: settings, to: "a@example.test", sendMail: async () => false }),
    [{ channel: "ntfy", ok: true, error: null }, { channel: "email", ok: false, error: "not set up to send" }]);
  assert.equal(got[0].title, "UMS test alert");
  assert.deepEqual(await al.sendTest({ ...none, ntfySettings: { ...settings, token: "tk_wrong" } }), [{ channel: "ntfy", ok: false, error: "ntfy answered 403" }]);
  assert.match((await al.sendTest({ ...none, ntfySettings: { ...settings, token: "" } }))[0].error, /UMS_NTFY_TOKEN not set/);
});

test("heartbeat: /health-style status, and 30 minutes without one is a high alert (design rule 15)", async () => {
  assert.equal(al.LIMITS.heartbeatMinutes, 15);
  await al.beat(pool);
  assert.equal((await al.beat(pool)).silent, false);
  const st = await al.heartbeatStatus(pool);
  assert.equal(st.ok, true);
  assert.ok(st.heartbeat_minutes < 1);
  assert.equal((await last("system.heartbeat")).flag, null);

  // Pretend the last heartbeat was some minutes ago (in a transaction that is rolled back).
  const c = await owner.connect();
  const ago = async (minutes) => {
    await c.query("rollback");
    await c.query("begin");
    await c.query("alter table audit_log disable trigger audit_log_locked"); // rolled back with the rest
    await c.query(`update audit_log set occurred_at = now() - make_interval(mins => $1) where action = 'system.heartbeat'`, [minutes]);
  };
  try {
    await ago(29);
    assert.equal((await al.heartbeatStatus(c)).ok, true);
    assert.equal((await al.beat(c)).silent, false, "one missed is not an alert");
    await ago(31);
    await c.query(`insert into audit_log (action, outcome) values ('class.create','ok')`);
    const late = await al.heartbeatStatus(c);
    assert.deepEqual([late.ok, late.quiet_hours], [false, 0], "other rows don't stand in for the heartbeat");
    assert.equal((await al.beat(c)).silent, true);
    const row = (await c.query(`select flag, flag_reason from audit_log where action = 'system.heartbeat' order by id desc limit 1`)).rows[0];
    assert.deepEqual(row, { flag: "high", flag_reason: "no heartbeat for 31 minutes" });
    assert.equal((await al.heartbeatStatus(c)).ok, true, "well again");
  } finally {
    await c.query("rollback");
    c.release();
  }
});

test("a running UMS that can't write its log for 30 minutes alerts straight away, once, then again after it recovered", async () => {
  let clock = 0, down = true;
  const db = { query: (...a) => (down ? Promise.reject(new Error("database down")) : pool.query(...a)) };
  const sent = [], mails = [];
  let ntfyWorks = false;
  const beatOnce = al.heart(db, { now: () => clock, ...NONE, ntfyOn: true,
    ntfy: async (m) => { if (!ntfyWorks) throw new Error("ntfy down"); sent.push(m); return true; } });
  const at = (minutes) => { clock = minutes * 60_000; return beatOnce(); };
  assert.equal(await at(15), 60_000, "tried again a minute later");
  await at(29);
  assert.equal(sent.length, 0);
  await at(30);
  ntfyWorks = true;
  await at(31);
  await at(32);
  assert.equal(sent.length, 1, "kept until a channel takes it, then not repeated");
  assert.equal(sent[0].title, "UMS alert: no heartbeat for 31 minutes");
  assert.equal(sent[0].priority, 4);
  down = false;
  assert.equal(await at(33), 15 * 60_000);
  down = true;
  await at(48);
  assert.equal(sent.length, 1);
  await at(63);
  assert.equal(sent.length, 2);

  // A database that never answers counts as failing too.
  clock = 0;
  const stuck = al.heart({ query: () => new Promise(() => {}) }, { now: () => clock, timeoutMs: 20, ...NONE, to: "alerts@example.test", sendMail: async (m) => { mails.push(m); return true; } });
  clock = 30 * 60_000;
  assert.equal(await stuck(), 60_000);
  assert.match(mails[0].subject, /no heartbeat for 30 minutes/);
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
