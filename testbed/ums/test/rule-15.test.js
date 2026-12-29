// Design rule 15's limits for mass changes to pupils, failed sign-ins from one
// address and apps that stop syncing (migration 052).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { adminOp } = await import("../src/admin.js");
const { audit } = await import("../src/people.js");
const { appsNotSyncing, flagAppsNotSyncing, sweepCounts } = await import("../src/alerts.js");
const { copyEvents } = await import("../src/keycloakevents.js");
const { changesRoutes } = await import("../src/changes.js");
const { archiveSchool } = await import("../src/archive.js");

const q = async (sql, p) => (await pool.query(sql, p)).rows;
const one = async (sql, p) => (await q(sql, p))[0];
let n = 0;
const account = async (admin = false) => (await one(`insert into account (keycloak_sub, email, is_platform_admin, created_at) values ($1,$2,$3, now() - interval '30 days') returning id`,
  [randomUUID(), `r15-${++n}-${Date.now()}@example.test`, admin])).id;
/** A made-up school with a class of this many pupils. */
async function school(pupils) {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'SA') returning id`, [`R15 ${++n}`])).id;
  const s = (await one(`insert into school (group_id, name, short_code, country_code, verification) values ($1,$2,$3,'SA','verified') returning id`, [g, `R15 school ${n}`, `r15-${n}-${Date.now().toString(36)}`])).id;
  const c = (await one(`insert into class (school_id, group_id, name) values ($1,$2,'7A') returning id`, [s, g])).id;
  const people = [];
  for (let i = 0; i < pupils; i++) {
    const p = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Rae','Quill') returning id`, [await account(), g])).id;
    const m = (await one(`insert into membership (person_id, school_id, role, status, started_at) values ($1,$2,'pupil','active', now()) returning id`, [p, s])).id;
    await pool.query(`insert into class_member (class_id, person_id, role) values ($1,$2,'pupil')`, [c, p]);
    people.push({ p, m });
  }
  return { g, s, c, people };
}
const highs = (actor) => q(`select action, flag_reason from audit_log where actor_account_id = $1 and flag = 'high' order by id`, [actor]);
const REASON = "mass change: 31 pupils deleted, archived or moved in 10 minutes by one person";

before(async () => { await migrate({ log: () => {} }); });
after(async () => { await pool.query(`update keycloak_event_copy set copied_to = 'epoch', last_ok_at = now()`); await pool.end(); });

test("one person taking pupils out one at a time: the 31st in 10 minutes is an alert, once, and one pupil counts once", async () => {
  const t = await school(33), me = await account(true);
  const outOfClass = (x) => adminOp("admin.class.remove_member", { accountId: me, params: { id: t.c, personId: x.p }, query: { role: "pupil" } });
  const endPlace = (x) => adminOp("admin.membership.change", { accountId: me, params: { id: x.m }, body: { action: "end" } });
  for (const x of t.people.slice(0, 15)) await outOfClass(x);
  for (const x of t.people.slice(0, 30)) await endPlace(x);
  assert.deepEqual(await highs(me), [], "30 different pupils is not over the limit");
  await endPlace(t.people[30]);
  assert.deepEqual(await highs(me), [{ action: "admin.membership.change", flag_reason: REASON }]);
  await endPlace(t.people[31]);
  assert.equal((await highs(me)).length, 1, "told once");
  assert.doesNotMatch(JSON.stringify(await highs(me)), /Rae|Quill/);

  // Someone else's changes, and older ones, don't add up with these.
  await pool.query(`update pupil_change set occurred_at = now() - interval '11 minutes' where actor_account_id = $1`, [me]);
  await endPlace(t.people[32]);
  assert.equal((await highs(me)).length, 1);
});

test("one action on more than 30 pupils is an alert too: a school archived, pupils deleted", async () => {
  const t = await school(31), me = await account(true);
  await tx(async (db) => {
    await archiveSchool(db, { schoolId: t.s, accountId: me });
    await audit(db, { actorAccount: me, groupId: t.g, action: "admin.school.archive" });
  });
  assert.deepEqual(await highs(me), [{ action: "admin.school.archive", flag_reason: REASON }]);

  const u = await school(31), you = await account();
  await tx(async (db) => {
    await db.query(`delete from class_member where class_id = $1`, [u.c]);
    await db.query(`delete from membership where school_id = $1`, [u.s]);
    await audit(db, { actorAccount: you, groupId: u.g, action: "noschool.class_delete", after: { pupils: 31 } });
  });
  assert.deepEqual(await highs(you), [{ action: "noschool.class_delete", flag_reason: REASON }]);
});

test("not counted: joining, being refused, staff, jobs with nobody behind them, and changes that were undone", async () => {
  const t = await school(31), me = await account();
  await tx(async (db) => { // a job
    await db.query(`update membership set status = 'left' where school_id = $1`, [t.s]);
    await audit(db, { action: "retention.jobs" });
  });
  await tx(async (db) => { // back again
    await db.query(`update membership set status = 'active' where school_id = $1`, [t.s]);
    await audit(db, { actorAccount: me, action: "x.restore" });
  });
  await assert.rejects(tx(async (db) => {
    await db.query(`update membership set status = 'left' where school_id = $1`, [t.s]);
    await audit(db, { actorAccount: me, action: "x.undone" });
    throw new Error("undo");
  }));
  await pool.query(`update class_member set status = 'pending' where class_id = $1`, [t.c]);
  await tx(async (db) => {
    await db.query(`update class_member set status = 'left' where class_id = $1`, [t.c]);
    await db.query(`update membership set role = 'teacher' where school_id = $1`, [t.s]);
    await db.query(`update membership set status = 'left' where school_id = $1`, [t.s]);
    await audit(db, { actorAccount: me, action: "x.other" });
  });
  assert.deepEqual(await highs(me), []);
  assert.equal((await one(`select count(*)::int as n from pupil_change where actor_account_id = $1`, [me])).n, 0);
});

// --- failed sign-ins --------------------------------------------------------------------

const kc = (events) => ({ serviceUserId: async () => randomUUID(),
  savedEvents: async (kind, { from, first, max }) => (kind === "user" ? events : []).filter((e) => e.time >= from).sort((a, b) => a.time - b.time).slice(first, first + max) });
const START = Date.now() - 3 * 3600_000;
/** `count` failed sign-ins from an address, one every `gap` seconds, going round `names` usernames. */
const tries = (ip, count, names, { gap = 10, from = START, error = "user_not_found" } = {}) => Array.from({ length: count }, (_, i) => ({
  id: randomUUID(), time: from + i * gap * 1000, type: "LOGIN_ERROR", clientId: "ums-signup", ipAddress: ip, error, details: { username: `maya${i % names}@example.test` } }));
const spray = async (events) => {
  await pool.query(`update keycloak_event_copy set copied_to = 'epoch'`);
  await copyEvents({ tx, kc: kc(events) });
  return q(`select source_id, flag_reason from audit_log where flag = 'high' and source_id = any($1) order by id`, [events.map((e) => `keycloak:${e.id}`)]);
};

test("20 failed sign-ins from one address across 5 usernames in 10 minutes is an alert, once an hour", async () => {
  const events = tries("203.0.113.20", 40, 5);
  const got = await spray(events);
  assert.deepEqual(got, [{ source_id: `keycloak:${events[19].id}`, flag_reason: "20 failed sign-ins across 5 usernames from one address in 10 minutes" }]);
  assert.equal((await spray(tries("203.0.113.20", 20, 5, { from: START + 65 * 60_000 }))).length, 1, "an hour later it is told again");
  assert.equal((await one(`select count(*)::int as n from failed_sign_in where who like '%maya%'`)).n, 0, "what was typed is never kept");
});

test("tries at Keycloak's admin console count too, and the alert says so", async () => {
  const events = tries("203.0.113.27", 20, 5, { error: "invalid_user_credentials" }), ids = events.map((e) => `keycloak:${e.id}`);
  await pool.query(`update keycloak_event_copy set copied_to = 'epoch'`);
  await copyEvents({ tx, kc: { serviceUserId: async () => randomUUID(),
    savedEvents: async (kind, { first }) => (kind === "console_user" && !first ? events : []) } });
  const reasons = (await q(`select flag_reason from audit_log where source_id = any($1) order by occurred_at`, [ids])).map((r) => r.flag_reason);
  assert.equal(reasons[18], "a sign-in to Keycloak's admin console was refused");
  assert.equal(reasons[19], "a sign-in to Keycloak's admin console was refused; 20 failed sign-ins across 5 usernames from one address in 10 minutes");
});

test("under the limits: 19 tries, 4 usernames, spread over longer, other addresses, or not a wrong password", async () => {
  assert.deepEqual(await spray(tries("203.0.113.21", 19, 5)), []);
  assert.deepEqual(await spray(tries("203.0.113.22", 40, 4)), []);
  assert.deepEqual(await spray(tries("203.0.113.23", 40, 10, { gap: 35 })), []);
  assert.deepEqual(await spray([...tries("203.0.113.24", 15, 5), ...tries("203.0.113.25", 15, 5)]), []);
  assert.deepEqual(await spray(tries("203.0.113.26", 40, 10, { error: "expired_code" })), []);
});

// --- apps ----------------------------------------------------------------------------------

test("an app that has not read the archived accounts for 24 hours is an alert, once until it reads them again", async () => {
  const code = `r15-app-${Date.now().toString(36)}`, t = await school(0);
  await pool.query(`insert into app (code, name, keycloak_client_id, data_mode, approved) values ($1,'R15 app',$1,'school_agreement',true)`, [code]);
  const overdue = async () => (await appsNotSyncing(pool)).some((a) => a.code === code);
  const flagged = async () => (await flagAppsNotSyncing(pool)).includes(code);
  const set = (hours) => pool.query(`update app set changes_read_at = now() - make_interval(hours => $2) where code = $1`, [code, hours]);
  assert.equal(await overdue(), false, "nobody uses it yet");
  await pool.query(`insert into school_app (school_id, app_code, changed_at) values ($1,$2, now() - interval '23 hours')`, [t.s, code]);
  assert.equal(await overdue(), false, "a new app gets 24 hours");
  await pool.query(`update school_app set changed_at = now() - interval '25 hours' where app_code = $1`, [code]);
  assert.equal(await flagged(), true, "never read");
  assert.equal(await flagged(), false, "told once");
  const last = () => one(`select flag, flag_reason, after from audit_log where action = 'app.not_syncing' and after->>'app' = $1 order by id desc limit 1`, [code]);
  assert.deepEqual([(await last()).flag, (await last()).flag_reason], ["high", `app ${code} has never read the archived accounts`]);

  const app = express();
  app.use(changesRoutes({ db: pool, verify: async () => ({ azp: code, preferred_username: `service-account-${code}` }) }));
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  try {
    assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/v1/apps/changes`, { headers: { authorization: "Bearer t" } })).status, 200);
  } finally { server.close(); }
  assert.equal(await overdue(), false, "reading it puts it right");
  await set(23);
  assert.equal(await overdue(), false);
  await set(25);
  assert.equal(await flagged(), true, "and a new silence is told again");
  assert.match((await last()).flag_reason, /has not read the archived accounts for 24 hours/);
  await pool.query(`update app set data_mode = 'no_personal_data' where code = $1`, [code]);
  assert.equal(await overdue(), false, "an app with no personal data has nothing to sync");
});

test("the short-lived counts are deleted after a day", async () => {
  await pool.query(`insert into pupil_change (person_id, change, occurred_at) values ($1,'moved', now() - interval '25 hours')`, [randomUUID()]);
  await pool.query(`insert into failed_sign_in (occurred_at, ip, who) values (now() - interval '25 hours','203.0.113.30','x')`);
  await sweepCounts(pool);
  for (const t of ["pupil_change", "failed_sign_in"]) assert.equal((await one(`select count(*)::int as n from ${t} where occurred_at < now() - interval '1 day'`)).n, 0);
});
