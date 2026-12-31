// GDPR day 5: every retention period (src/retentionjobs.js), the apps'
// archived and removed feed (migration 036, src/changes.js) and one person's
// rights requests (src/rights.js). Against a throwaway *_test database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { config } = await import("../src/config.js");
const rj = await import("../src/retentionjobs.js");
const { appChanges, changesRoutes } = await import("../src/changes.js");
const { rightsSummary, sendDataLink } = await import("../src/rights.js");
const { adminOp, _setAdminKeycloak, _setAdminMailer } = await import("../src/admin.js");
const { archiveSchool, unarchiveSchool } = await import("../src/archive.js");
const { deleteGroupsAndAccounts } = await import("../src/cleanup.js");

let n = 0;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const count = async (sql, p) => (await one(sql, p)).n;
const uniq = () => `${Date.now().toString(36)}${++n}`;

// Fakes: no real Keycloak or email.
const loginsDeleted = [];
const deleteLogin = async (sub) => { loginsDeleted.push(sub); };
const mailbox = [];
const mail = async (m) => { mailbox.push(m); return true; };
_setAdminKeycloak({ deleteUser: deleteLogin });
_setAdminMailer(mail);

async function acct(opts) {
  const u = uniq();
  const r = await one(`insert into account (keycloak_sub, email, username, last_login_at, created_at) values ($1,$2,$3,$4, coalesce($5::timestamptz, now())) returning id, keycloak_sub`,
    [randomUUID(), opts?.email === false ? null : `rj${u}@example.test`, opts?.email === false ? `rj-${u}` : null, opts?.lastLogin ?? null, opts?.created ?? null]);
  return r;
}
/** A school with the app switched on, a school admin, a class. */
async function school(app = "dino") {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'SA') returning id`, [`Rj ${uniq()}`])).id;
  const s = (await one(`insert into school (group_id, name, short_code, country_code, verification) values ($1,$2,$3,'SA','verified') returning id`,
    [g, `Rj school ${n}`, `rj-${uniq()}`])).id;
  const c = (await one(`insert into class (school_id, group_id, name) values ($1,$2,'7A') returning id`, [s, g])).id;
  if (app) await pool.query(`insert into school_app (school_id, app_code) values ($1,$2)`, [s, app]);
  const admin = await member({ groupId: g, schoolId: s, role: "school_admin" });
  return { groupId: g, schoolId: s, classId: c, admin };
}
async function member({ groupId, schoolId, role = "pupil", classId = null, accountOpts = {} }) {
  const a = await acct(accountOpts);
  const p = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Rae','Quill') returning id`, [a.id, groupId])).id;
  const m = (await one(`insert into membership (person_id, school_id, role, status, started_at) values ($1,$2,$3,'active', now()) returning id`, [p, schoolId, role])).id;
  if (classId) await pool.query(`insert into class_member (class_id, person_id, role) values ($1,$2,$3)`, [classId, p, role === "pupil" ? "pupil" : "teacher"]);
  return { accountId: a.id, sub: a.keycloak_sub, personId: p, membershipId: m };
}
const feedFor = async (personId) => (await pool.query(`select change, reason, school_id, apps from account_change where person_id = $1 order by id`, [personId])).rows;
const job = (plan, key) => plan.jobs.find((j) => j.key === key);

before(async () => { await migrate({ log: () => {} }); });
after(async () => { await pool.end(); });

// --- the feed --------------------------------------------------------------------

test("feed: leaving a school, archiving and unarchiving it, and a login switched off each write a row with ids only", async () => {
  const t = await school();
  const p = await member({ groupId: t.groupId, schoolId: t.schoolId, classId: t.classId });

  await pool.query(`update membership set status = 'left', ended_at = now() where id = $1`, [p.membershipId]);
  let f = await feedFor(p.personId);
  assert.deepEqual(f.map((r) => [r.change, r.reason]), [["archived", "left_school"]]);
  assert.equal(f[0].school_id, t.schoolId);
  assert.deepEqual(f[0].apps, ["dino"]);

  const q = await member({ groupId: t.groupId, schoolId: t.schoolId });
  await tx((db) => archiveSchool(db, { schoolId: t.schoolId }));
  await tx((db) => unarchiveSchool(db, { schoolId: t.schoolId }));
  f = await feedFor(q.personId);
  assert.deepEqual(f.map((r) => [r.change, r.reason]), [["archived", "school_archived"], ["restored", "school_unarchived"]]);

  await pool.query(`update account set status = 'suspended' where id = $1`, [q.accountId]);
  await pool.query(`update account set status = 'active' where id = $1`, [q.accountId]);
  f = await feedFor(q.personId);
  assert.deepEqual(f.slice(2).map((r) => [r.change, r.reason]), [["archived", "login_suspended"], ["restored", "login_active"]]);
  const cols = Object.keys((await pool.query(`select * from account_change limit 1`)).rows[0]).sort();
  assert.deepEqual(cols, ["apps", "change", "class_id", "group_id", "id", "occurred_at", "person_id", "reason", "role", "school_id"], "no names or logins in the feed");
});

test("feed: a removed person, and a school's whole group deleted, write 'removed' with the school's apps", async () => {
  const t = await school("db-sim");
  const p = await member({ groupId: t.groupId, schoolId: t.schoolId });
  await tx((db) => deleteGroupsAndAccounts(db, [t.groupId], []));
  const f = await feedFor(p.personId);
  assert.equal(f.at(-1).change, "removed");
  assert.deepEqual(f.at(-1).apps, ["db-sim"], "the school's apps are read before they go");
});

test("feed: an app the school switched off, or that is no longer approved, still hears of people who never signed in to it", async () => {
  const { appForClient } = await import("../src/apps.js");
  const t = await school("db-sim");
  const code = `gone-${randomUUID().slice(0, 8)}`;
  await pool.query(`insert into app (code, name, keycloak_client_id, approved) values ($1,'Gone app',$1,true),($1 || 'x','Never on',$1 || 'x',true)`, [code]);
  await pool.query(`insert into school_app (school_id, app_code) values ($1,$2)`, [t.schoolId, code]);
  const p = await member({ groupId: t.groupId, schoolId: t.schoolId });
  await pool.query(`update school_app set enabled = false where school_id = $1 and app_code = $2`, [t.schoolId, code]);
  assert.deepEqual(await feedFor(p.personId), [], "switching an app off writes no row itself");
  await pool.query(`update app set approved = false where code = $1`, [code]);

  await pool.query(`update membership set status = 'left', ended_at = now() where id = $1`, [p.membershipId]);
  await pool.query(`delete from membership where person_id = $1`, [p.personId]);
  await pool.query(`delete from person where id = $1`, [p.personId]);
  const f = await feedFor(p.personId);
  assert.deepEqual(f.map((r) => [r.change, r.apps]), [["archived", ["db-sim", code]], ["removed", ["db-sim", code]]]);

  assert.equal(await appForClient(pool, code), code, "its own token still opens the feed");
  const rows = (await appChanges(pool, code, { after: 0 })).changes;
  assert.deepEqual(rows.map((r) => [r.person_id, r.change]), [[p.personId, "archived"], [p.personId, "removed"]]);
  assert.deepEqual(Object.keys(rows[1]).sort(), ["change", "class_id", "group_id", "id", "occurred_at", "person_id", "reason", "role", "school_id"], "no name, login or list of apps");
  assert.deepEqual((await appChanges(pool, `${code}x`, { after: 0 })).changes, [], "an app that was never on hears nothing");
});

test("feed API: an app sees only its own people, pages with after, and needs an app (service account) token", async () => {
  const t = await school("db-sim");
  const other = await school("dino");
  const mine = await member({ groupId: t.groupId, schoolId: t.schoolId });
  const notMine = await member({ groupId: other.groupId, schoolId: other.schoolId });
  await pool.query(`update membership set status = 'left', ended_at = now() where id = any($1::uuid[])`, [[mine.membershipId, notMine.membershipId]]);

  const all = await appChanges(pool, "db-sim", { after: 0, limit: 1000 });
  assert.ok(all.changes.some((c) => c.person_id === mine.personId));
  assert.ok(!all.changes.some((c) => c.person_id === notMine.personId));
  const first = await appChanges(pool, "db-sim", { after: 0, limit: 1 });
  assert.equal(first.changes.length, 1);
  assert.equal(first.more, true);
  const next = await appChanges(pool, "db-sim", { after: first.next_after, limit: 1000 });
  assert.ok(next.changes.every((c) => c.id > first.next_after));
  await assert.rejects(appChanges(pool, "db-sim", { after: "x" }), (e) => e.code === "bad_request");

  const app = express();
  const tokens = {
    app: { azp: "db-sim", preferred_username: "service-account-db-sim" },
    person: { azp: "db-sim", preferred_username: "rae", email: "rae@example.test" },
    stranger: { azp: "nobody", preferred_username: "service-account-nobody" },
  };
  app.use(changesRoutes({ db: pool, verify: async (t) => { if (!tokens[t]) throw new Error("bad signature"); return tokens[t]; } }));
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.code }));
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/v1/apps/changes`;
  const get = (tok, q = "") => fetch(base + q, { headers: tok ? { authorization: `Bearer ${tok}` } : {} });
  try {
    assert.equal((await get(null)).status, 401);
    assert.equal((await get("forged")).status, 401);
    assert.equal((await (await get("person")).json()).error, "app_token_required");
    assert.equal((await get("stranger")).status, 403);
    const ok = await get("app", "?after=0&limit=1000");
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.ok(body.changes.some((c) => c.person_id === mine.personId && c.change === "archived"));
  } finally {
    server.close();
  }
});

// --- retention jobs --------------------------------------------------------------

test("preview (the default) counts what is due and changes nothing", async () => {
  assert.equal(config.retention.jobs, "preview", "new deletion jobs default to preview");
  const t = await school();
  const p = await member({ groupId: t.groupId, schoolId: t.schoolId, classId: t.classId });
  await pool.query(`insert into activity_event (app_code, idempotency_key, group_id, person_id, event_type, occurred_at) values ('dino',$1,$2,$3,'login', now() - interval '25 months')`,
    [randomUUID(), t.groupId, p.personId]);
  await pool.query(`update membership set status = 'left', ended_at = now() - interval '100 days' where id = $1`, [p.membershipId]);

  const r = await rj.runJobs({ tx, deleteLogin, mail });
  assert.equal(r.mode, "preview");
  assert.ok(job(r.plan, "activity").due >= 1);
  assert.ok(job(r.plan, "leavers").due >= 1);
  assert.ok(await one(`select 1 from person where id = $1`, [p.personId]), "nothing deleted");
  assert.equal(await count(`select count(*)::int n from activity_event where person_id = $1`, [p.personId]), 1);
  assert.equal((await one(`select mode from retention_run order by id desc limit 1`)).mode, "preview");
  assert.equal(r.plan._leavers, undefined, "the shown plan has counts only");
});

test("delete: old activity and audit go, recent stay", async () => {
  const t = await school();
  const p = await member({ groupId: t.groupId, schoolId: t.schoolId });
  const ins = (age) => pool.query(`insert into activity_event (app_code, idempotency_key, group_id, person_id, event_type, occurred_at) values ('dino',$1,$2,$3,'login', now() - $4::interval)`,
    [randomUUID(), t.groupId, p.personId, age]);
  await ins("25 months"); await ins("23 months");
  const marker = randomUUID();
  await pool.query(`insert into audit_log (occurred_at, action, target_id, outcome) values (now() - interval '6 years 1 day', 'test.old', $1, 'ok'),
                    (now() - interval '5 years', 'test.recent', $1, 'ok')`, [marker]);
  await rj.runJobs({ tx, mode: "delete", deleteLogin, mail });
  assert.equal(await count(`select count(*)::int n from activity_event where person_id = $1`, [p.personId]), 1);
  assert.deepEqual((await pool.query(`select action from audit_log where target_id = $1`, [marker])).rows.map((r) => r.action), ["test.recent"]);
  assert.ok(await one(`select 1 from audit_log where action = 'retention.jobs' order by id desc limit 1`));
});

test("delete: a pupil who left 90+ days ago is deleted and the apps are told; 89 days is kept; a left class place goes", async () => {
  const t = await school();
  const gone = await member({ groupId: t.groupId, schoolId: t.schoolId, classId: t.classId });
  const recent = await member({ groupId: t.groupId, schoolId: t.schoolId, classId: t.classId });
  const stays = await member({ groupId: t.groupId, schoolId: t.schoolId, classId: t.classId });
  await pool.query(`update membership set status = 'left', ended_at = now() - interval '91 days' where id = $1`, [gone.membershipId]);
  await pool.query(`update membership set status = 'left', ended_at = now() - interval '89 days' where id = $1`, [recent.membershipId]);
  await pool.query(`update class_member set status = 'left', left_at = now() - interval '91 days' where person_id = $1`, [stays.personId]);

  const r = await rj.runJobs({ tx, mode: "delete", deleteLogin, mail });
  assert.ok(r.results.leavers.deleted >= 1);
  assert.ok(!(await one(`select 1 from person where id = $1`, [gone.personId])));
  assert.ok(!(await one(`select 1 from account where id = $1`, [gone.accountId])), "their only login goes too");
  assert.ok(loginsDeleted.includes(gone.sub));
  assert.deepEqual((await feedFor(gone.personId)).at(-1), { change: "removed", reason: "left_school_90_days", school_id: null, apps: ["dino"] });
  assert.ok(await one(`select 1 from person where id = $1`, [recent.personId]));
  assert.ok(await one(`select 1 from person where id = $1`, [stays.personId]), "still at the school");
  assert.equal(await count(`select count(*)::int n from class_member where person_id = $1`, [stays.personId]), 0, "the old class place goes");
});

test("delete: a leaver who can't be removed is reported, not forced", async () => {
  const t = await school();
  const owner = await member({ groupId: t.groupId, schoolId: t.schoolId, role: "teacher" });
  await pool.query(`insert into group_role (person_id, role) values ($1,'owner')`, [owner.personId]);
  await pool.query(`update membership set status = 'left', ended_at = now() - interval '120 days' where id = $1`, [owner.membershipId]);
  const r = await rj.runJobs({ tx, mode: "delete", deleteLogin, mail });
  assert.ok(await one(`select 1 from person where id = $1`, [owner.personId]));
  assert.ok(r.results.leavers.blockers.some((b) => b.person_id === owner.personId));
});

test("inactive logins: flagged after 2 years with one email per school admin (no names), unflagged by signing in, deleted 90 days later", async () => {
  const t = await school();
  const sleepy = await member({ groupId: t.groupId, schoolId: t.schoolId, accountOpts: { lastLogin: new Date(Date.now() - 800 * 86400_000) } });
  const wakes = await member({ groupId: t.groupId, schoolId: t.schoolId, accountOpts: { created: new Date(Date.now() - 800 * 86400_000) } });
  const admin = await one(`select email from account where id = $1`, [t.admin.accountId]);
  mailbox.length = 0;

  await rj.runJobs({ tx, mode: "delete", deleteLogin, mail });
  const flag = await one(`select delete_after, notified from inactive_account_flag where account_id = $1`, [sleepy.accountId]);
  assert.ok(flag);
  assert.ok(flag.notified.includes(t.schoolId));
  const toAdmin = mailbox.filter((m) => m.to === admin.email);
  assert.equal(toAdmin.length, 1, "one email to the school admin for both");
  assert.match(toAdmin[0].subject, /^2 accounts/);
  assert.doesNotMatch(toAdmin[0].text, /Rae|Quill|@example/, "no names or logins in the email");
  assert.ok(await one(`select 1 from person where id = $1`, [sleepy.personId]), "flagged, not deleted");

  // One signs in: their flag goes at the next run.
  await pool.query(`update account set last_login_at = now() where id = $1`, [wakes.accountId]);
  // 91 days later, the other is deleted.
  const later = new Date(Date.now() + 91 * 86400_000);
  await rj.runJobs({ tx, now: later, mode: "delete", deleteLogin, mail });
  assert.ok(!(await one(`select 1 from person where id = $1`, [sleepy.personId])));
  assert.equal((await feedFor(sleepy.personId)).at(-1).reason, "inactive_2_years");
  assert.ok(await one(`select 1 from person where id = $1`, [wakes.personId]));
  assert.ok(!(await one(`select 1 from inactive_account_flag where account_id = $1`, [wakes.accountId])));
});

test("site admins' logins are never flagged as inactive", async () => {
  const a = await acct({ lastLogin: new Date(Date.now() - 900 * 86400_000) });
  await pool.query(`update account set is_platform_admin = true where id = $1`, [a.id]);
  await rj.runJobs({ tx, mode: "delete", deleteLogin, mail });
  assert.ok(!(await one(`select 1 from inactive_account_flag where account_id = $1`, [a.id])));
  await pool.query(`update account set is_platform_admin = false, last_login_at = now() where id = $1`, [a.id]);
});

test("old billing goes after 6 years; the Retention plan also counts records and home accounts run elsewhere", async () => {
  const pe = `rj-${uniq()}`;
  await pool.query(`insert into paddle_event (event_id, event_type, received_at, outcome) values ($1,'x', now() - interval '6 years 1 day','applied'), ($2,'x', now(),'applied')`, [pe, `${pe}-new`]);
  const r = await rj.runJobs({ tx, mode: "delete", deleteLogin, mail });
  assert.ok(!(await one(`select 1 from paddle_event where event_id = $1`, [pe])));
  assert.ok(await one(`select 1 from paddle_event where event_id = $1`, [`${pe}-new`]));
  assert.ok(job(r.plan, "agreements").note.includes("records.js"));
  assert.ok(job(r.plan, "home_data").note.includes("UMS_HOME_LAPSE_JOBS"));
});

test("the live stack passes both deletion settings to UMS, on preview until they are set", () => {
  const compose = readFileSync(new URL("../../../deploy/docker-compose.yml", import.meta.url), "utf8");
  for (const k of ["UMS_RETENTION_JOBS", "UMS_HOME_LAPSE_JOBS"]) assert.ok(compose.includes(`${k}: \${${k}:-preview}`), k);
});

test("inactive login in a home account: the parent who set it up is emailed", async () => {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('home',$1,'SA') returning id`, [`Rj home ${uniq()}`])).id;
  const parent = await acct({});
  const pp = (await one(`insert into person (account_id, group_id, given_name) values ($1,$2,'Pam') returning id`, [parent.id, g])).id;
  await pool.query(`insert into group_role (person_id, role) values ($1,'owner')`, [pp]);
  const child = await acct({ email: false, lastLogin: new Date(Date.now() - 800 * 86400_000) });
  await pool.query(`insert into person (account_id, group_id, given_name) values ($1,$2,'Kit')`, [child.id, g]);
  const parentEmail = (await one(`select email from account where id = $1`, [parent.id])).email;
  mailbox.length = 0;
  await rj.runJobs({ tx, mode: "delete", deleteLogin, mail });
  const sent = mailbox.filter((m) => m.to === parentEmail);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /home account/);
  assert.doesNotMatch(sent[0].text, /Kit/);
});

test("inactive login of a pupil who signed up alone: they are emailed themselves", async () => {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('home',$1,'GB') returning id`, [`Rj self ${uniq()}`])).id;
  const pupil = await acct({ lastLogin: new Date(Date.now() - 800 * 86400_000) });
  await pool.query(`update account set self_signed_up_at = now() - interval '900 days' where id = $1`, [pupil.id]);
  await pool.query(`insert into person (account_id, group_id) values ($1,$2)`, [pupil.id, g]);
  const { email } = await one(`select email from account where id = $1`, [pupil.id]);
  mailbox.length = 0;
  await rj.runJobs({ tx, mode: "delete", deleteLogin, mail });
  const sent = mailbox.filter((m) => m.to === email);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /If you want to keep it, sign in before/);
});

// --- rights requests -------------------------------------------------------------

test("rights: summary shows counts and apps without names, a data link goes to their own email, delete reaches the feed", async () => {
  const t = await school("dino");
  const p = await member({ groupId: t.groupId, schoolId: t.schoolId, classId: t.classId });
  const s = await tx((db) => rightsSummary(db, p.personId));
  assert.equal(s.person.name, "Rae Q.");
  assert.equal(s.holds.memberships, 1);
  assert.equal(s.holds.class_places, 1);
  assert.deepEqual(s.apps_that_may_hold_a_copy, ["dino"]);
  assert.doesNotMatch(JSON.stringify(s), /@example|Quill/);

  mailbox.length = 0;
  const r = await sendDataLink(pool, p.personId, { mail });
  assert.equal(r.sent, true);
  const email = (await one(`select email from account where id = $1`, [p.accountId])).email;
  assert.equal(mailbox[0].to, email);
  assert.match(mailbox[0].text, /\/account/);
  assert.doesNotMatch(mailbox[0].text, /Rae|Quill/, "the email holds no data");

  const card = await member({ groupId: t.groupId, schoolId: t.schoolId, accountOpts: { email: false } });
  await assert.rejects(sendDataLink(pool, card.personId, { mail }), (e) => e.code === "no_email");

  // Through the admin API, as the site admin pages and connector do.
  const admin = await acct({});
  await pool.query(`update account set is_platform_admin = true where id = $1`, [admin.id]);
  const viaApi = await adminOp("admin.read.person_rights", { accountId: admin.id, params: { id: p.personId } });
  assert.equal(viaApi.person.person_id, p.personId);
  await adminOp("admin.person.remove", { accountId: admin.id, params: { id: p.personId }, body: { confirm: true, reason: "rights_request" } });
  assert.ok(!(await one(`select 1 from person where id = $1`, [p.personId])));
  assert.deepEqual((await feedFor(p.personId)).at(-1), { change: "removed", reason: "rights_request", school_id: null, apps: ["dino"] });
  const audited = await one(`select after from audit_log where action = 'admin.person.remove' and target_id = $1 order by id desc limit 1`, [p.personId]);
  assert.equal(audited.after.reason, "rights_request");
  const plan = await adminOp("admin.read.retention", { accountId: admin.id });
  assert.ok(plan.jobs.find((j) => j.key === "home_data"));
  await pool.query(`update account set is_platform_admin = false where id = $1`, [admin.id]);
});
