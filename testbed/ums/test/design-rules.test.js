// Changes from the review against the company design rules (Leroy, Dec 29 2026):
// totals, names, country, pilots, refused requests, flags, the audit log's lock,
// deleting again after a restore, and the Report a concern page.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { owner } = await import("./logins.js");
const { migrate } = await import("../src/migrate.js");
const { adminOp } = await import("../src/admin.js");
const { audit } = await import("../src/people.js");
const { removePerson } = await import("../src/removal.js");
const { noteCrossSchool, targetOf } = await import("../src/crossschool.js");
const { ASK_ABOVE, backAgain, deleteAgain, parseDeleted, waitForKeycloak } = await import("../src/deleteagain.js");
const inst = await import("../src/installation.js");
const pl = await import("../src/pilot.js");
const ag = await import("../src/agreements.js");
const ss = await import("../src/schoolsettings.js");
const { contextFor } = await import("../src/context.js");
const { legalRoutes } = await import("../src/legal.js");

const q = async (sql, p) => (await pool.query(sql, p)).rows;
const one = async (sql, p) => (await q(sql, p))[0];
let n = 0;
const account = async (admin = false) => (await one(`insert into account (keycloak_sub, email, is_platform_admin, created_at) values ($1,$2,$3, now() - interval '30 days') returning id`,
  [randomUUID(), `dr-${++n}-${Date.now()}@example.test`, admin])).id;
async function school({ verification = "verified" } = {}) {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'GB') returning id`, [`DR ${++n}`])).id;
  const s = (await one(`insert into school (group_id, name, short_code, country_code, verification) values ($1,$2,$3,'GB',$4) returning id`, [g, `DR school ${n}`, `dr-${n}-${Date.now().toString(36)}`, verification])).id;
  const c = (await one(`insert into class (school_id, group_id, name) values ($1,$2,'7A') returning id`, [s, g])).id;
  const add = async (role) => {
    const acct = await account();
    const p = (await one(`insert into person (account_id, group_id, given_name) values ($1,$2,'Rae') returning id`, [acct, g])).id;
    await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,$3,'active')`, [p, s, role]);
    return { acct, p };
  };
  return { g, s, c, add };
}
const UK = { ...inst.readInstallation({ UMS_INSTALLATION: "uk", UMS_HOSTING_REGION: "GB", UMS_BACKUP_REGION: "GB" }), guest: true, teacher: true, school: true };
async function inUk(fn) { const was = inst._setInstallation(UK); try { return await fn(); } finally { inst._setInstallation(was); } }

before(async () => { await migrate({ log: () => {} }); });
after(async () => { await pool.end(); });

// --- rule 11: anonymous totals -------------------------------------------------------

test("a pupil's work goes into totals only when every school of theirs opted in and nobody objected", async () => {
  const t = await school(), kid = await t.add("pupil"), boss = await account(true);
  assert.equal(await ss.inTotals(pool, kid.p), false, "off until the school opts in");
  await pool.query(`update school set anonymised_use = true where id = $1`, [t.s]);
  assert.equal(await ss.inTotals(pool, kid.p), true);
  const object = (objects) => adminOp("admin.person.totals_objection", { accountId: boss, params: { id: kid.p }, body: { objects } });
  await object(true);
  assert.equal(await ss.inTotals(pool, kid.p), false);
  assert.deepEqual((await one(`select before, after from audit_log where action = 'person.totals_objection' and target_id = $1`, [kid.p])),
    { before: { objects: false }, after: { objects: true } });
  await object(false);
  assert.equal(await ss.inTotals(pool, kid.p), true);
  await assert.rejects(object("yes"), { code: "bad_request" });
  assert.equal(await ss.inTotals(pool, (await t.add("teacher")).p), false, "only pupils");
});

// --- rule 2: a pupil needs no name ------------------------------------------------------

test("site admin makes a pupil with no name; staff still need one, and a pupil can't sign in with an email address", async () => {
  const t = await school(), boss = await account(true);
  const make = (body) => adminOp("admin.person.create", { accountId: boss, body: { school_id: t.s, password: "long-enough-1", ...body } });
  await assert.rejects(make({ role: "teacher", login: `t${Date.now()}` }), /first name/);
  await assert.rejects(make({ role: "pupil", login: "kid@example.test" }), /not an email/);
  await assert.rejects(make({ role: "pupil", login: "x" }), /3 to 30/, "no name is not the problem");
});

// --- rules 24, 25, 35: country and pilots -------------------------------------------------

test("apps are told the country, and that none is set, so a UK pupil never misses the sign-in notice", () => {
  const view = (env) => { const v = inst.publicView(inst.readInstallation(env)); return [v.country, v.show_monitoring_notice]; };
  assert.deepEqual(view({ UMS_INSTALLATION: "uk" }), ["GB", true]);
  assert.deepEqual(view({ UMS_INSTALLATION: "sa" }), ["SA", false]);
  assert.deepEqual(view({}), [null, true]);
  assert.deepEqual(view({ UMS_INSTALLATION: "" }), [null, true], "as docker-compose.yml passes it when it is left out");
  assert.deepEqual(view({ UMS_DATA_REGION: "GB" }), ["GB", true]);
});

test("on the UK installation a pilot opens nothing and can't be started; dates are UK dates", async () => {
  const t = await school({ verification: "unverified" }), staff = await t.add("teacher");
  await tx((db) => pl.setSchoolRollout(db, { schoolId: t.s, rollout: "pilot", actor: {} })); // on a Saudi server
  assert.equal((await ag.agreementState(pool, t.g)).state, "pilot");
  const acc = await one(`select * from account where id = $1`, [staff.acct]);
  await inUk(async () => {
    assert.equal(pl.isSchoolOpen({ verification: "unverified", rollout: "pilot", pilot_until: null }), false);
    assert.equal((await ag.agreementState(pool, t.g)).state, "none");
    assert.equal((await q(`select 1 from school s where s.id = $1 and ${pl.schoolOpen("s")}`, [t.s])).length, 0);
    await assert.rejects(tx((db) => pl.setSchoolRollout(db, { schoolId: t.s, rollout: "pilot", actor: {} })), { code: "pilots_off" });
    await assert.rejects(contextFor(pool, { account: acc, groupId: t.g, appCode: "dino" }));
    await tx((db) => pl.setSchoolRollout(db, { schoolId: t.s, rollout: "school_wide", actor: {} }));
    assert.equal(inst.localToday(new Date("2027-01-10T22:30:00Z")), "2027-01-10");
    assert.equal(inst.localToday(new Date("2027-07-10T23:30:00Z")), "2027-07-11", "summer time");
  });
  assert.equal(inst.localToday(new Date("2027-01-10T22:30:00Z")), "2027-01-11", "Riyadh");
});

// --- rule 15: refused requests, flags, and the audit log's lock ----------------------------

test("being refused another school's class, pupil or school is an alert; being refused at your own is not", async () => {
  const [mine, other] = [await school(), await school()];
  const me = await mine.add("teacher"), kid = await other.add("pupil"), own = await mine.add("pupil");
  const note = (path) => noteCrossSchool(pool, { accountId: me.acct, personId: me.p, via: "dino", target: targetOf(path), code: "forbidden" });
  assert.equal(await note(`/v1/classes/${mine.c}/members`), false);
  assert.equal(await note(`/v1/persons/${own.p}/fields`), false);
  assert.equal(await note(`/v1/classes/${randomUUID()}/members`), false, "no such class");
  assert.equal(await note(`/v1/me/classes`), false);
  assert.equal(await note(`/v1/persons/${kid.p}/fields`), true);
  assert.equal(await note(`/v1/classes/${other.c}/members`), true);
  assert.equal(await note(`/v1/schools/${other.s}/apps`), true);
  assert.equal(await note(`/v1/groups/${other.g}/entitlements`), true);
  const rows = await q(`select flag, outcome, target_type, target_id, after from audit_log where actor_account_id = $1 and action = 'access.cross_school' order by id`, [me.acct]);
  assert.deepEqual(rows.map((r) => [r.flag, r.outcome, r.target_type]), [["high", "refused", "person"], ["warn", "refused", "class"], ["warn", "refused", "school"], ["warn", "refused", "group"]]);
  assert.deepEqual(rows[0].after, { code: "forbidden", school_ids: [other.s] });

  // A parent may ask about their child's school.
  const parent = { acct: await account() };
  parent.p = (await one(`insert into person (account_id, group_id) values ($1,$2) returning id`, [parent.acct, other.g])).id;
  assert.equal(await noteCrossSchool(pool, { accountId: parent.acct, target: { type: "school", id: other.s } }), true);
  await pool.query(`insert into guardianship (guardian_person_id, pupil_person_id, relationship, status) values ($1,$2,'mother','active')`, [parent.p, kid.p]);
  assert.equal(await noteCrossSchool(pool, { accountId: parent.acct, target: { type: "school", id: other.s } }), false);
});

test("changes to a breach contact, access rules and app permissions are warning signs", async () => {
  for (const action of ["school.breach_contact", "access.rules", "access.field_group", "access.field_group.remove", "access.app_scopes", "access.app_approval"]) {
    assert.equal((await audit(pool, { action }))?.flag, "warn", action);
  }
});

test("the audit log can't be changed, cut short or emptied; only alerted_at is filled in, once", async () => {
  const locked = { hint: "records_locked" };
  const id = (await one(`insert into audit_log (action, outcome) values ('class.create','ok') returning id`)).id;
  await assert.rejects(pool.query(`update audit_log set action = 'x' where id = $1`, [id]), locked);
  await assert.rejects(pool.query(`update audit_log set alerted_at = now(), outcome = 'error' where id = $1`, [id]), locked);
  await assert.rejects(pool.query(`delete from audit_log where id = $1`, [id]), locked);
  await assert.rejects(owner.query(`truncate audit_log`), locked);
  await assert.rejects(pool.query(`truncate audit_log`), { code: "42501" });
  await pool.query(`update audit_log set alerted_at = now() where id = $1`, [id]);
  await assert.rejects(pool.query(`update audit_log set alerted_at = null where id = $1`, [id]), locked);
  const old = (await one(`insert into audit_log (action, outcome, occurred_at) values ('class.create','ok', now() - interval '6 years 1 day') returning id`)).id;
  assert.equal((await pool.query(`delete from audit_log where id = $1`, [old])).rowCount, 1);
});

// --- rule 31: after a restore ---------------------------------------------------------------

/** Puts a deleted person back as a restored backup would. */
async function comeBack(t, { p, acct }, role = "pupil") {
  await pool.query(`insert into account (id, keycloak_sub, username) values ($1,$2,$3)`, [acct, randomUUID(), `back-${acct}`]);
  await pool.query(`insert into person (id, account_id, group_id, created_at) values ($1,$2,$3, now() - interval '10 days')`, [p, acct, t.g]);
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,$3,'active')`, [p, t.s, role]);
}

test("everyone deleted after the backup is deleted again, login too, and apps are told again", async () => {
  const t = await school(), gone = await t.add("pupil"), stays = await t.add("pupil"), owner = await t.add("school_admin");
  await tx((db) => removePerson(db, gone.p, { deleteLogin: async () => {}, reason: "rights_request" }));
  const row = await one(`select * from account_change where person_id = $1 and change = 'removed'`, [gone.p]);
  await comeBack(t, gone);
  await pool.query(`insert into group_role (person_id, role) values ($1,'owner')`, [owner.p]);
  const csv = `${gone.p},${row.occurred_at.toISOString()},${row.reason}\n${randomUUID()},2026-12-01T00:00:00.123456Z,removed\n${owner.p},${new Date(Date.now() + 1000).toISOString()},removed\n`;
  const people = await backAgain(pool, parseDeleted(csv));
  assert.deepEqual(people.map((x) => x.person_id).sort(), [gone.p, owner.p].sort());

  const logins = [];
  const r = await deleteAgain({ tx, deleteLogin: async (sub) => { logins.push(sub); } }, people);
  assert.equal(r.deleted, 1);
  assert.deepEqual(r.left.map((l) => l.person_id), [owner.p]);
  assert.match(r.left[0].why, /only owner/);
  assert.equal(logins.length, 1);
  assert.deepEqual((await q(`select id from person where id = any($1)`, [[gone.p, stays.p]])).map((x) => x.id), [stays.p]);
  assert.equal(await one(`select 1 from account where id = $1`, [gone.acct]), undefined);
  const again = await one(`select id, reason from account_change where person_id = $1 and change = 'removed' order by id desc limit 1`, [gone.p]);
  assert.equal(again.reason, "rights_request");
  assert.ok(Number(again.id) > Number(row.id) + 1_000_000, "past anything an app has read");
  const log = await one(`select after, flag from audit_log where action = 'restore.deleted_again' order by id desc limit 1`);
  assert.deepEqual(log, { after: { deleted: 1, not_deleted: 1 }, flag: "high" });
});

test("someone made after that deletion is left alone, and a list that can't be read is refused", async () => {
  const t = await school(), kid = await t.add("pupil");
  assert.deepEqual(await backAgain(pool, parseDeleted(`${kid.p},2020-01-01T00:00:00Z,removed`)), []);
  assert.deepEqual(parseDeleted("\n"), []);
  assert.throws(() => parseDeleted("nonsense"), /line 1/);
});

test("deleting again waits for a Keycloak that is still starting, but not for ever", async () => {
  let asked = 0;
  const starting = async () => { if (++asked < 3) throw new Error("503 Bootstrap in progress"); };
  await waitForKeycloak(starting, { pauseMs: 1 });
  assert.equal(asked, 3);
  await assert.rejects(waitForKeycloak(async () => { throw new Error("503"); }, { tries: 2, pauseMs: 1 }), /503/);
});

test("the script asks before deleting many people", async () => {
  const t = await school();
  const ids = [];
  for (let i = 0; i <= ASK_ABOVE; i++) ids.push((await t.add("pupil")).p);
  const at = new Date(Date.now() + 60_000).toISOString();
  const run = await new Promise((ok) => {
    const c = spawn(process.execPath, ["scripts/delete-again.js"], { cwd: new URL("..", import.meta.url), env: process.env });
    let out = ""; c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { out += d; });
    c.on("close", (code) => ok({ code, out }));
    c.stdin.end(ids.map((p) => `${p},${at},removed`).join("\n"));
  });
  assert.equal(run.code, 3, run.out);
  assert.match(run.out, new RegExp(`${ASK_ABOVE + 1} people`));
  assert.equal((await one(`select count(*)::int as n from person where id = any($1)`, [ids])).n, ids.length, "nobody was deleted");
});

// --- rule 21 -----------------------------------------------------------------------------------

test("Report a concern says how to complain, to the ICO too in the UK, and how fast we answer", async () => {
  const app = express(); app.use(legalRoutes);
  const server = app.listen(0); await new Promise((r) => server.once("listening", r));
  const page = async () => (await fetch(`http://127.0.0.1:${server.address().port}/concern`)).text();
  try {
    const uk = await inUk(page);
    for (const re of [/5 working days/, /within one month/, /have your complaint within 30 days/, /pass it to the school/, /ico\.org\.uk/, /unsubscribe@mr-salih\.org/]) assert.match(uk, re);
    assert.doesNotMatch(await page(), /ico\.org\.uk/, "not on the Saudi installation");
  } finally { server.close(); }
});
