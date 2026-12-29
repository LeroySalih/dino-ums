// Keycloak's saved events are copied into the audit log ("Breach detection process", UMS-6).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

import { changeAuditLog } from "./unlocked.js";
const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { copyEvents, copyRun, flagStuckCopy } = await import("../src/keycloakevents.js");
const { heartbeatStatus, beat } = await import("../src/alerts.js");

const SELF = randomUUID();
/** A stand-in Keycloak holding these events, answering as the real one does: from a time, oldest first, in pages. */
const keycloak = (user = [], admin = [], console_user = [], console_admin = []) => ({
  serviceUserId: async () => SELF,
  savedEvents: async (kind, { from, first, max }) => ({ user, admin, console_user, console_admin })[kind]
    .filter((e) => e.time >= from).sort((a, b) => a.time - b.time).slice(first, first + max),
});
const ev = (type, more = {}) => ({ id: randomUUID(), time: Date.now(), type, clientId: "reading-ranger", ipAddress: "203.0.113.9", ...more });
const row = async (e) => (await pool.query(`select * from audit_log where source_id = $1`, [`keycloak:${e.id}`])).rows[0];
const account = async (more = "") => {
  const sub = randomUUID();
  const a = (await pool.query(`insert into account (keycloak_sub, email, is_platform_admin) values ($1,$2,$3) returning id`, [sub, `ke-${sub}@example.test`, more === "admin"])).rows[0];
  return { sub, id: a.id };
};
const reset = () => pool.query(`update keycloak_event_copy set copied_to = 'epoch', last_ok_at = now()`);

before(async () => { await migrate({ log: () => {} }); });
after(async () => { await reset(); await pool.end(); });

test("sign-ins and wrong passwords are copied once, with ids, app, time and address, never what was typed", async () => {
  await reset();
  const a = await account(), time = Date.now() - 20 * 86400_000;
  const ok = ev("LOGIN", { userId: a.sub, time, details: { username: "maya.jones" } });
  const wrong = ev("LOGIN_ERROR", { userId: a.sub, error: "invalid_user_credentials", details: { username: "maya.jones" } });
  const nobody = ev("LOGIN_ERROR", { error: "user_not_found", details: { username: "maya@example.test" } });
  const kc = keycloak([ok, wrong, nobody]);
  assert.deepEqual(await copyEvents({ tx, kc }), { user: 3, admin: 0, console_user: 0, console_admin: 0 });
  assert.deepEqual(await copyEvents({ tx, kc }), { user: 0, admin: 0, console_user: 0, console_admin: 0 }, "nothing is copied twice");
  const r = await row(ok);
  assert.deepEqual([r.action, r.outcome, r.actor_account_id, r.ip, r.after.client], ["keycloak.login", "ok", a.id, "203.0.113.9", "reading-ranger"]);
  assert.equal(new Date(r.occurred_at).getTime(), time, "the time it happened, so it is kept 6 years from then");
  const w = await row(wrong);
  assert.deepEqual([w.outcome, w.actor_account_id, w.target_id, w.after.error], ["refused", null, a.id, "invalid_user_credentials"]);
  for (const e of [ok, wrong, nobody]) assert.doesNotMatch(JSON.stringify(await row(e)), /maya/i);
});

test("more events than one page, many in the same millisecond, all arrive", async () => {
  await reset();
  const time = Date.now() - 86400_000;
  const all = Array.from({ length: 650 }, (_, i) => ev("LOGOUT", { time: time + (i < 450 ? 0 : i) }));
  assert.equal((await copyEvents({ tx, kc: keycloak(all) })).user, 650);
  const late = ev("LOGOUT", { time: time + 640 });
  assert.equal((await copyEvents({ tx, kc: keycloak([...all, late]) })).user, 1, "one saved late is still found");
});

test("Keycloak may start deleting old events only after every one is copied", async () => {
  await reset();
  const old = Array.from({ length: 250 }, (_, i) => ev("LOGIN", { time: Date.now() - 40 * 86400_000 + i }));
  let told = 0, inLog;
  const kc = { ...keycloak(old), eventsCopied: async () => {
    told++;
    inLog = (await pool.query(`select count(*)::int as n from audit_log where source_id = any($1)`, [old.map((e) => `keycloak:${e.id}`)])).rows[0].n;
  } };
  const page2Fails = { ...kc, savedEvents: async (kind, q) => { if (q.from > old[0].time) throw new Error("500"); return kc.savedEvents(kind, q); } };
  await assert.rejects(copyRun({ tx, kc: page2Fails }));
  assert.equal(told, 0, "half a copy doesn't count");
  await copyRun({ tx, kc });
  assert.deepEqual([told, inLog], [1, 250]);
  await copyRun({ tx, kc });
  assert.equal(told, 2, "said after every copy, in case Keycloak was set up again while UMS ran");
  await assert.rejects(copyRun({ tx, kc: { ...kc, eventsCopied: async () => { throw new Error("404"); } } }), "a Keycloak that can't be told counts as a failed run");
});

test("a locked account is a warning sign; high for a site admin", async () => {
  const pupil = await account(), admin = await account("admin");
  const one = ev("USER_DISABLED_BY_TEMPORARY_LOCKOUT", { userId: pupil.sub }), two = ev("USER_DISABLED_BY_TEMPORARY_LOCKOUT_ERROR", { userId: admin.sub });
  await copyEvents({ tx, kc: keycloak([one, two]) });
  assert.equal((await row(one)).flag, "warn");
  assert.equal((await row(two)).flag, "high");
  assert.equal((await row(two)).target_id, admin.id);
});

test("a change made in Keycloak itself is high; UMS's own is not", async () => {
  const change = (userId) => ({ id: randomUUID(), time: Date.now(), operationType: "UPDATE", resourceType: "USER", resourcePath: `users/${randomUUID()}`,
    representation: `{"lastName":"Jones"}`, authDetails: { userId, clientId: randomUUID(), ipAddress: "203.0.113.4" } });
  const own = change(SELF), console_ = change(randomUUID());
  assert.equal((await copyEvents({ tx, kc: keycloak([], [own, console_]) })).admin, 2);
  assert.deepEqual([(await row(own)).flag, (await row(own)).after.by], [null, "ums"]);
  const r = await row(console_);
  assert.deepEqual([r.flag, r.after.operation, r.after.path], ["high", "UPDATE", console_.resourcePath]);
  assert.doesNotMatch(JSON.stringify(r), /Jones/);
});

test("the admin console: sign-ins, wrong passwords, credential and admin changes are high; signing out is not", async () => {
  const who = randomUUID();
  const con = (type, more) => ev(type, { clientId: "security-admin-console", userId: who, ...more });
  const login = con("LOGIN"), wrong = con("LOGIN_ERROR", { error: "invalid_user_credentials", details: { username: "maya.jones" } });
  const locked = con("USER_DISABLED_BY_TEMPORARY_LOCKOUT"), code = con("REMOVE_CREDENTIAL"), out = con("LOGOUT");
  const change = { id: randomUUID(), time: Date.now(), operationType: "CREATE", resourceType: "USER", resourcePath: `users/${randomUUID()}`,
    authDetails: { userId: who, ipAddress: "203.0.113.4" } };
  const kc = keycloak([], [], [login, wrong, locked, code, out], [change]);
  assert.deepEqual(await copyEvents({ tx, kc }), { user: 0, admin: 0, console_user: 5, console_admin: 1 });
  assert.deepEqual(await copyEvents({ tx, kc }), { user: 0, admin: 0, console_user: 0, console_admin: 0 });
  const r = await row(login);
  assert.deepEqual([r.action, r.outcome, r.flag, r.after.keycloak_user, r.ip], ["keycloak.console_login", "ok", "high", who, "203.0.113.9"]);
  const w = await row(wrong);
  assert.deepEqual([w.outcome, w.flag, w.after.error], ["refused", "high", "invalid_user_credentials"]);
  assert.doesNotMatch(JSON.stringify(w), /maya/i);
  assert.deepEqual([(await row(locked)).flag, (await row(code)).flag, (await row(out)).flag], ["high", "high", null]);
  const c = await row(change);
  assert.deepEqual([c.action, c.flag, c.after.operation, c.after.by], ["keycloak.console_admin_change", "high", "CREATE", who]);
});

test("copied rows don't hide a silent log, and a copy that fails for a day is a high alert, once", async () => {
  await beat(pool);
  await copyEvents({ tx, kc: keycloak([ev("LOGIN", { time: Date.now() - 5 * 86400_000 })]) });
  assert.ok((await heartbeatStatus(pool)).quiet_hours < 1, "an old event copied now doesn't look like a gap");
  await changeAuditLog(pool, `delete from audit_log where action = 'keycloak.copy_failed'`);
  await assert.rejects(copyEvents({ tx, kc: { ...keycloak(), savedEvents: async () => { throw new Error("403"); } } }));
  assert.equal(await flagStuckCopy({ tx }), false, "not in the first day");
  await pool.query(`update keycloak_event_copy set last_ok_at = now() - interval '25 hours' where kind = 'admin'`);
  assert.equal(await flagStuckCopy({ tx }), true);
  assert.equal(await flagStuckCopy({ tx }), false, "once a day");
  assert.equal((await pool.query(`select flag from audit_log where action = 'keycloak.copy_failed'`)).rows[0].flag, "high");
});
