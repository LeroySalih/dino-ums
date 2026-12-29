// Pupil data access rules, stage 2 (Leroy, Dec 22 2026): year leaders,
// the school's additional fields and their matrix, changing names, adding
// pupils and resetting PINs through the rules, and the database's own limit
// (row level security) on what a parent, a teacher and a school can reach.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import express from "express";
import { SignJWT } from "jose";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");
const dataDir = mkdtempSync(join(tmpdir(), "ums-stage2-"));
process.env.UMS_KEY_FILE = join(dataDir, "key.json");

const { asViewer, pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { config } = await import("../src/config.js");
const { signingKey } = await import("../src/keys.js");
const { web } = await import("../src/web.js");
const { createWebSession } = await import("../src/websession.js");
const { capsFor } = await import("../src/caps.js");
const access = await import("../src/access.js");
const fields = await import("../src/pupilfields.js");
const leaders = await import("../src/yearleaders.js");
const { setSchoolRoles, schoolRoles } = await import("../src/schoolroles.js");
const { schoolExport, selfExport } = await import("../src/exports.js");
const { pupilNoticeStatus, markPupilNoticeSeen } = await import("../src/pupilnotice.js");
const { rightsSummary } = await import("../src/rights.js");
const { removePerson } = await import("../src/removal.js");
const { audit } = await import("../src/people.js");
const { _setFieldKeys, newKey } = await import("../src/fieldcrypt.js");

const KEY = newKey("t2");
const PORT = 20000 + (process.pid % 20000);
let n = 0, pages, api, base;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];

before(async () => {
  await migrate({ log: () => {} });
  _setFieldKeys(KEY);
  await signingKey();
  const app = express();
  app.use(web);
  await new Promise((r) => { pages = app.listen(0, r); });
  base = `http://127.0.0.1:${pages.address().port}`;
  // The real API, as its own process.
  api = spawn(process.execPath, ["src/server.js"], { cwd: new URL("..", import.meta.url), env: { ...process.env, UMS_FIELD_KEYS: KEY, PORT: String(PORT) }, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  for (const s of [api.stdout, api.stderr]) s.on("data", (d) => { log += d; });
  for (let i = 0; ; i++) {
    if (await fetch(`http://127.0.0.1:${PORT}/health`).then((r) => r.ok, () => false)) break;
    if (i > 100) throw new Error(`the API did not start: ${log}`);
    await new Promise((r) => setTimeout(r, 100));
  }
});
after(async () => { api?.kill(); pages?.close(); _setFieldKeys(null); await pool.end(); rmSync(dataDir, { recursive: true, force: true }); });

const ALL = ["create", "read", "update", "delete"];
/**
 * A school with its rules on. 7DT (year 7, DT): teacher, pupils p1 and p2.
 * 7SC (year 7, Science): teacher sci, pupil p1. 8DT (year 8, DT): pupil p3.
 * p1's parent is `parent`. An app approved for everything these tests use.
 */
async function school({ approve = ["basic", "sign_in", "additional"], mode = "on" } = {}) {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'GB') returning id`, [`S2 group ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification, rollout, access_rules)
    values ($1,$2,$3,'GB','verified','pilot',$4) returning *`, [g, `S2 School ${n}`, `s2-${n}-${Date.now()}`, mode]);
  const cls = (code, year, subject) => one(`insert into class (school_id, group_id, name, code, subject, year_group) values ($1,$2,$3,$3,$4,$5) returning *`, [s.id, g, code, subject, year]);
  const c = { dt7: await cls("7DT", 7, "DT"), sc7: await cls("7SC", 7, "Science"), dt8: await cls("8DT", 8, "DT") };
  const accounts = {};
  const person = async (name, role, classes = []) => {
    const acc = await one(`insert into account (keycloak_sub, email) values ($1,$2) returning *`, [randomUUID(), `s2-${++n}-${Date.now()}@example.test`]);
    const id = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,$3,'Testname') returning id`, [acc.id, g, name])).id;
    if (role) await pool.query(`insert into membership (person_id, school_id, role, status, started_at) values ($1,$2,$3,'active',now())`, [id, s.id, role]);
    for (const x of classes) await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,$3,'active')`, [x.id, id, role]);
    accounts[name] = acc;
    return id;
  };
  const p = { p1: await person("p1", "pupil", [c.dt7, c.sc7]), p2: await person("p2", "pupil", [c.dt7]), p3: await person("p3", "pupil", [c.dt8]),
    teacher: await person("teacher", "teacher", [c.dt7]), sci: await person("sci", "teacher", [c.sc7]), leader: await person("leader", "teacher"),
    admin: await person("admin", "school_admin"), parent: await person("parent") };
  await pool.query(`insert into guardianship (guardian_person_id, pupil_person_id, relationship, status, confirmed_at) values ($1,$2,'mother','active',now())`, [p.parent, p.p1]);
  const app = `s2x${++n}x${Date.now()}`;
  await pool.query(`insert into app (code, name, keycloak_client_id, approved, teacher_flow, school_flow) values ($1,'S2 App',$1,true,true,true)`, [app]);
  await pool.query(`insert into school_app (school_id, app_code) values ($1,$2)`, [s.id, app]);
  for (const k of ["basic", "sign_in", "sensitive", "additional"]) await pool.query(`insert into app_scope (app_code, group_key, actions) values ($1,$2,$3)`, [app, k, ALL]);
  for (const k of approve) await pool.query(`insert into school_app_scope (school_id, app_code, group_key, actions) values ($1,$2,$3,$4)`, [s.id, app, k, ALL]);
  const as = (who) => ({ sub: p[who], aud: app, grp: g, acct: accounts[who].id });
  const add = (label, roles, extra = {}) => tx((db) => fields.addPupilField(db, { schoolId: s.id, label, kind: "number", purpose: "To test it", roles, ...extra }));
  const set = (who, pupil, field, value, opts = {}) => asViewer(p[who], (db) => access.setPupilField(db, { ctx: as(who), personId: p[pupil], field, value, auditDb: pool, ...opts }));
  const see = (who, pupil) => asViewer(p[who], (db) => access.onePupil(db, { ctx: as(who), personId: p[pupil] })).then((r) => r.schools[0].fields);
  const token = async (who) => new SignJWT({ acct: accounts[who].id, grp: g, caps: await capsFor(pool, p[who]) })
    .setProtectedHeader({ alg: "RS256", typ: "at+jwt" }).setIssuer(config.publicUrl).setAudience(app).setSubject(p[who]).setIssuedAt().setExpirationTime("5m").sign((await signingKey()).privateKey);
  const call = async (who, method, path, body) => {
    const r = await fetch(`http://127.0.0.1:${PORT}${path}`, { method, headers: { authorization: `Bearer ${await token(who)}`, "content-type": "application/json" }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  return { g, s, c, p, app, accounts, as, add, set, see, call };
}
const lead = (t, who, years) => tx((db) => leaders.setYearLeader(db, { schoolId: t.s.id, personId: t.p[who], years }));
const refused = (code) => (e) => { assert.equal(e.code, code, e.message); return true; };

// --- the database's own limit ---------------------------------------------------------------

const names = (viewer) => asViewer(viewer, async (db) => (await db.query(`select id from person`)).rows.map((r) => r.id));

test("row level security: a parent reaches only themselves and their linked children, whatever the query asks for", async () => {
  const t = await school();
  await school();
  assert.deepEqual((await names(t.p.parent)).sort(), [t.p.parent, t.p.p1].sort());
  assert.deepEqual(await names(t.p.p2), [t.p.p2], "a pupil reaches only themselves");
  await pool.query(`update guardianship set status = 'revoked' where guardian_person_id = $1`, [t.p.parent]);
  assert.deepEqual(await names(t.p.parent), [t.p.parent], "nothing once the link is removed");
});

test("row level security: staff reach their own school and never another", async () => {
  const t = await school(), other = await school();
  const seen = new Set(await names(t.p.teacher));
  for (const k of ["p1", "p2", "p3", "teacher", "admin"]) assert.ok(seen.has(t.p[k]), k);
  for (const id of Object.values(other.p)) assert.ok(!seen.has(id), "no one from the other school");
  await pool.query(`update membership set status = 'left' where person_id = $1`, [t.p.teacher]);
  assert.deepEqual(await names(t.p.teacher), [t.p.teacher], "nothing after they leave");
});

test("row level security: wrong permissions don't let a parent see or change another child's details", async () => {
  const t = await school();
  const f = await t.add("House points", [{ role: "guardian" }, { role: "school_admin", write: true }]);
  await t.set("admin", "p1", f.key, 5);
  await t.set("admin", "p2", f.key, 9);
  await asViewer(t.p.parent, async (db) => {
    assert.deepEqual((await db.query(`select person_id from pupil_detail where field_key = $1`, [f.key])).rows.map((r) => r.person_id), [t.p.p1]);
    assert.equal((await db.query(`update pupil_detail set value = 'x' where person_id = $1`, [t.p.p2])).rowCount, 0);
    assert.equal((await db.query(`update person set given_name = 'x' where id = $1`, [t.p.p2])).rowCount, 0);
  });
  await assert.rejects(asViewer(t.p.parent, (db) => db.query(`insert into pupil_detail (person_id, field_key, value) values ($1,'learning_support_plan','x')`, [t.p.p2])), /row-level security/);
  // Even if the checks above it are wrong: every parent is handed the whole school's rows.
  const all = (await pool.query(`select id from person where group_id = $1`, [t.g])).rowCount;
  assert.ok(all > 2);
  assert.equal((await pool.query(`select count(*)::int as n from person where id = any($1)`, [[t.p.p1, t.p.p2]])).rows[0].n, 2, "UMS's own jobs still see everyone");
});

test("row level security is forced, so it holds for the live database user, who owns the tables", async () => {
  const rows = (await pool.query(`select relname, relrowsecurity, relforcerowsecurity from pg_class where relname in ('person','pupil_detail') and relkind = 'r'`)).rows;
  assert.equal(rows.length, 2);
  for (const r of rows) assert.ok(r.relrowsecurity && r.relforcerowsecurity, r.relname);
});

// --- additional fields ----------------------------------------------------------------------

test("additional fields: each role gets what the matrix says, for the pupils that role reaches", async () => {
  const t = await school();
  const f = await t.add("Detentions", [{ role: "teacher" }, { role: "year_leader", write: true }, { role: "guardian" }, { role: "pupil" }]);
  await lead(t, "leader", [7]);
  assert.equal((await t.set("leader", "p1", f.key, 3)).action, "create");
  assert.equal((await t.see("teacher", "p1"))[f.key], 3);
  assert.equal((await t.see("parent", "p1"))[f.key], 3, "a parent sees their own child's");
  assert.equal((await t.see("p1", "p1"))[f.key], 3, "a pupil sees their own");
  assert.ok(!(f.key in await t.see("admin", "p1")), "not even school admins see it unless ticked");
  await assert.rejects(t.set("teacher", "p1", f.key, 4), refused("forbidden"));
  await assert.rejects(t.set("parent", "p1", f.key, 0), refused("forbidden"));
  await assert.rejects(t.set("p1", "p1", f.key, 0), refused("forbidden"));
  await assert.rejects(t.set("leader", "p3", f.key, 1), refused("forbidden"), "year 8 is not theirs");
  await assert.rejects(t.see("parent", "p2"), refused("not_found"));
  await assert.rejects(t.see("p2", "p1"), refused("not_found"));
  // The parent sees that field and nothing else.
  const parent = await t.see("parent", "p1");
  assert.deepEqual(Object.entries(parent).filter(([, v]) => v !== "restricted").map(([k]) => k), [f.key]);
  // Parent access off at the school: nothing at all.
  await pool.query(`update school set parent_access = false where id = $1`, [t.s.id]);
  await assert.rejects(t.see("parent", "p1"), refused("not_found"));
  // The value is sealed; the audit never has it.
  assert.match((await one(`select value from pupil_detail where field_key = $1`, [f.key])).value, /^v1:/);
  const audit = await one(`select after from audit_log where action = 'pupil.field' and target_id = $1 and outcome = 'ok'`, [t.p.p1]);
  assert.deepEqual(audit.after, { field: f.key, action: "create" });
});

test("a field for one subject reaches a teacher only through their classes for that subject", async () => {
  const t = await school();
  const f = await t.add("Target grade", [{ role: "teacher", write: true }], { kind: "text", subject: "dt" });
  await t.set("teacher", "p1", f.key, "7");
  assert.equal((await t.see("sci", "p1"))[f.key], "restricted", "the Science teacher of the same pupil");
  await assert.rejects(t.set("sci", "p1", f.key, "9"), refused("forbidden"));
  await assert.rejects(t.add("Other", [], { subject: "Latin" }), /No class at the school has the subject/);
});

test("a secure field needs the app to be approved for sensitive details; others need the additional approval", async () => {
  const plainOnly = await school();
  const f = await plainOnly.add("Behaviour note", [{ role: "teacher", write: true }], { kind: "text", secure: true });
  await assert.rejects(plainOnly.set("teacher", "p1", f.key, "x"), refused("forbidden"));
  assert.ok(!(f.key in await plainOnly.see("teacher", "p1")));
  const secureOnly = await school({ approve: ["basic", "sensitive"] });
  const a = await secureOnly.add("Behaviour note", [{ role: "teacher", write: true }], { kind: "text", secure: true });
  const b = await secureOnly.add("House", [{ role: "teacher", write: true }], { kind: "text" });
  await secureOnly.set("teacher", "p1", a.key, "x");
  await assert.rejects(secureOnly.set("teacher", "p1", b.key, "x"), refused("forbidden"));
});

test("a school's fields are its own; bad input is refused; removing a field deletes its values", async () => {
  const t = await school(), other = await school();
  const f = await t.add("Points", [{ role: "teacher", write: true }]);
  await assert.rejects(other.set("teacher", "p1", f.key, 1), refused("not_found"));
  await assert.rejects(tx((db) => fields.setFieldMatrix(db, { schoolId: other.s.id, matrix: { [f.key]: [] } })), refused("not_found"));
  await assert.rejects(tx((db) => fields.removePupilField(db, { schoolId: other.s.id, key: f.key })), refused("not_found"));
  await assert.rejects(t.add("points", []), refused("field_name_taken"));
  await assert.rejects(t.add("First name", []), refused("field_name_taken"));
  await assert.rejects(t.add("No reason", [], { purpose: " " }), /Say why/);
  await assert.rejects(t.add("X", [{ role: "guardian", write: true }]), /can only see/);
  await assert.rejects(t.add("X", [{ role: "nobody" }]), /no role/);
  await assert.rejects(t.set("teacher", "p1", f.key, "seven"), /must be a number/);
  await t.set("teacher", "p1", f.key, 7);
  const out = await schoolExport(pool, t.g);
  assert.deepEqual(out.pupil_details.map((d) => [d.label, d.value]), [["Points", 7]]);
  assert.equal(out.additional_fields[0].purpose, "To test it");
  const gone = await tx((db) => fields.removePupilField(db, { schoolId: t.s.id, key: f.key }));
  assert.equal(gone.pupils, 1);
  assert.equal((await pool.query(`select 1 from pupil_detail where field_key = $1`, [f.key])).rowCount, 0);
});

// --- year leaders ----------------------------------------------------------------------------

test("a year leader sees every pupil in their years as teachers do, and loses it with the role", async () => {
  const t = await school();
  await lead(t, "leader", [7]);
  assert.deepEqual((await capsFor(pool, t.p.leader)).find((c) => c.r === "year_leader"), { r: "year_leader", school: t.s.id, years: [7] });
  const p1 = await t.see("leader", "p1");
  assert.equal(p1.given_name, "p1");
  assert.equal(p1.family_name, "restricted");
  await assert.rejects(t.see("leader", "p3"), refused("not_found"));
  // The year on the school record wins over the classes'.
  await pool.query(`update membership set year_group = 7 where person_id = $1`, [t.p.p3]);
  assert.equal((await t.see("leader", "p3")).given_name, "p3");
  const r = await t.call("leader", "GET", `/v1/classes/${t.c.sc7.id}/members`);
  assert.equal(r.status, 200);
  assert.equal(r.body.capacity, "year_leader:year:7");
  assert.equal((await t.call("leader", "GET", `/v1/classes/${t.c.dt8.id}/members`)).status, 403);
  assert.deepEqual((await t.call("leader", "GET", "/v1/me/year-classes")).body.classes.map((c) => c.code), ["7DT", "7SC"]);
  // Archiving the role ends it, and restoring brings back no years.
  const roles = await schoolRoles(pool, t.s.id);
  await tx((db) => setSchoolRoles(db, { schoolId: t.s.id, roles: roles.filter((x) => x !== "year_leader") }));
  assert.equal((await pool.query(`select 1 from staff_year where person_id = $1`, [t.p.leader])).rowCount, 0);
  await assert.rejects(t.see("leader", "p1"), refused("not_found"));
  await assert.rejects(lead(t, "leader", [7]), refused("role_not_used"));
});

test("year leaders: only staff of the school, and no years takes the role away but not their other roles", async () => {
  const t = await school(), other = await school();
  await assert.rejects(tx((db) => leaders.setYearLeader(db, { schoolId: t.s.id, personId: other.p.teacher, years: [7] })), refused("not_found"));
  await assert.rejects(lead(t, "p1", [7]), refused("not_found"));
  await assert.rejects(lead(t, "leader", [99]), refused("bad_request"));
  await lead(t, "leader", [7, 8]);
  await lead(t, "leader", []);
  assert.deepEqual((await capsFor(pool, t.p.leader)).map((c) => c.r), ["teacher"]);
});

// --- names, adding pupils and resets ---------------------------------------------------------

test("names: school admins change them through the rules, teachers can't", async () => {
  const t = await school();
  const calls = [];
  const kc = { setNames: async (...a) => calls.push(a) };
  await assert.rejects(t.set("teacher", "p1", "given_name", "Ada", { kc }), refused("forbidden"));
  assert.equal((await t.set("admin", "p1", "given_name", "Ada", { kc })).action, "update");
  await t.set("admin", "p1", "family_name", "Newname", { kc });
  assert.deepEqual(await one(`select given_name, family_name from person where id = $1`, [t.p.p1]), { given_name: "Ada", family_name: "Newname" });
  assert.deepEqual(calls.at(-1)[1], { firstName: "Ada", lastName: "Newname" });
  await t.set("admin", "p1", "given_name", null, { kc }); // a pupil needs no name (GDPR rule 2)
  assert.equal((await one(`select given_name from person where id = $1`, [t.p.p1])).given_name, null);
  await assert.rejects(t.set("admin", "p1", "username", "x", { kc }), refused("not_found"));
});

test("adding pupils and resets: teachers keep both by default, and a school can switch each off", async () => {
  const t = await school();
  const addTo = (who, cls, extra = {}) => access.requireAddPupils(pool, { ctx: t.as(who), cls, capacity: null, withFamilyName: true, ...extra });
  const reset = (who, pupil) => access.requireReset(pool, { ctx: { ...t.as(who), caps: [] }, personId: t.p[pupil], what: "PIN" });
  assert.equal(await addTo("teacher", t.c.dt7), `teacher:school:${t.s.id}`);
  await assert.rejects(addTo("teacher", t.c.dt8), refused("forbidden"), "not their class");
  assert.ok(await addTo("admin", t.c.dt8));
  assert.ok(await reset("teacher", "p1"));
  await assert.rejects(reset("teacher", "p3"), refused("forbidden"));
  assert.ok(await reset("admin", "p3"));
  await lead(t, "leader", [7]);
  await assert.rejects(reset("leader", "p1"), refused("forbidden"), "year leaders see, but don't reset by default");
  await tx((db) => access.changeAccessRules(db, { schoolId: t.s.id, change: (rules) => rules.map((r) => (r.role === "teacher" ? { ...r, actions: ["read"] } : r)) }));
  await assert.rejects(addTo("teacher", t.c.dt7, { capacity: "teacher:class:x" }), refused("forbidden"));
  await assert.rejects(reset("teacher", "p1"), refused("forbidden"));
  const r = await t.call("teacher", "POST", `/v1/classes/${t.c.dt7.id}/pupils`, { given_name: "New" });
  assert.equal(r.status, 403);
  assert.equal((await t.call("teacher", "POST", `/v1/persons/${t.p.p1}/pin`)).status, 403);
  assert.equal((await t.call("teacher", "POST", `/v1/persons/${t.p.p1}/password`)).status, 403);
});

test("adding pupils and resets: off and shadow answer as before, and shadow logs what would be refused", async () => {
  const t = await school({ mode: "shadow", approve: [] });
  const log = [];
  const caps = await capsFor(pool, t.p.teacher);
  assert.equal(await access.requireAddPupils(pool, { ctx: t.as("teacher"), cls: t.c.dt7, capacity: "teacher:class:x", log: (l) => log.push(l) }), "teacher:class:x");
  assert.equal(await access.requireReset(pool, { ctx: { ...t.as("teacher"), caps }, personId: t.p.p1, what: "PIN", log: (l) => log.push(l) }), `teacher:class:${t.c.dt7.id}`);
  assert.equal(log.length, 2);
  assert.ok(log.every((l) => /would_refuse/.test(l) && !/Testname/.test(l)));
  await assert.rejects(access.requireReset(pool, { ctx: { ...t.as("teacher"), caps }, personId: t.p.p3, what: "PIN" }), refused("forbidden"));
});

test("the apps that add pupils and reset sign-ins today still ask for that after the change; the others don't", async () => {
  // DINO is widened in the same way, but other test files change what it asks for.
  const { rows } = await pool.query(`select app_code, group_key, actions from app_scope where app_code = any($1) and group_key in ('basic','sign_in') order by 1, 2`, [["material-shop", "kerf-sabre", "db-sim"]]);
  assert.deepEqual(rows.map((r) => `${r.app_code} ${r.group_key} ${r.actions.join("+")}`), ["db-sim basic read", "db-sim sign_in read",
    "kerf-sabre basic create+read", "kerf-sabre sign_in read+update", "material-shop basic create+read", "material-shop sign_in read+update"]);
});

// --- through the API ---------------------------------------------------------------------------

test("API: rosters carry additional fields with their labels; parents read and never write; other schools get 404", async () => {
  const t = await school(), other = await school();
  const f = await t.add("House points", [{ role: "teacher", write: true }, { role: "guardian" }]);
  const put = await t.call("teacher", "PUT", `/v1/persons/${t.p.p1}/fields/${f.key}`, { value: 12 });
  assert.equal(put.status, 200);
  const r = await t.call("teacher", "GET", `/v1/classes/${t.c.dt7.id}/members`);
  assert.deepEqual(r.body.additional_fields, [{ key: f.key, label: "House points", kind: "number", subject: null, secure: false }]);
  assert.equal(r.body.members.find((m) => m.person_id === t.p.p1)[f.key], 12);
  assert.equal(r.body.members.find((m) => m.person_id === t.p.p2)[f.key], null);
  const parent = await t.call("parent", "GET", `/v1/persons/${t.p.p1}/fields`);
  assert.equal(parent.body.schools[0].fields[f.key], 12);
  assert.equal((await t.call("parent", "GET", `/v1/persons/${t.p.p2}/fields`)).status, 404);
  assert.equal((await t.call("parent", "PUT", `/v1/persons/${t.p.p1}/fields/${f.key}`, { value: 1 })).status, 403);
  assert.equal((await t.call("parent", "PUT", `/v1/persons/${t.p.p2}/fields/${f.key}`, { value: 1 })).status, 404);
  assert.equal((await t.call("parent", "GET", "/v1/me/children")).body.children[0].person_id, t.p.p1);
  assert.equal((await other.call("admin", "GET", `/v1/persons/${t.p.p1}/fields`)).status, 404);
  const mine = await t.call("parent", "GET", "/v1/me/access");
  assert.deepEqual(mine.body.schools[0].additional_fields.map((x) => [x.role, x.reach, x.actions]), [["guardian", "children", ["read"]]]);
});

// --- the school admin's screens -------------------------------------------------------------------

async function admin(t, who = "admin") {
  let cookie;
  const { csrf } = await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId: t.accounts[who].id });
  const get = async (section) => (await fetch(`${base}/school/${t.s.id}?section=${section}`, { headers: { cookie } })).text();
  const post = (path, f = []) => fetch(`${base}/school/${t.s.id}${path}`, { method: "post", redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams([["csrf", csrf], ...f]) });
  return { get, post };
}
const rulesOf = async (t, role) => (await access.schoolAccess(pool, t.s.id)).rules.filter((r) => r.role === role).map((r) => `${r.reach}/${r.field_group}/${r.actions.join("+")}`);

test("screens: a school admin changes, adds and removes rules one role at a time", async () => {
  const t = await school();
  const a = await admin(t);
  const page = await a.get("pupil-rules");
  assert.match(page, /<h2 id="pupil-rules">Rules for each role<\/h2>/);
  assert.match(page, /name="act" value="own_classes\|sign_in\|update" checked/);
  const before = await rulesOf(t, "school_admin");
  const r = await a.post("/access/rules/teacher", [["row", "own_classes|basic"], ["row", "own_classes|sign_in"], ["act", "own_classes|basic|read"]]);
  assert.equal(r.headers.get("location"), `/school/${t.s.id}?section=pupil-rules&done=access_rules`);
  assert.deepEqual(await rulesOf(t, "teacher"), ["own_classes/academic/read", "own_classes/basic/read"], "academic was not on the form, so it stays");
  assert.deepEqual(await rulesOf(t, "school_admin"), before);
  await a.post("/access/rules", [["role", "librarian"], ["reach", "school"], ["group", "basic"], ["act", "read"]]);
  assert.deepEqual(await rulesOf(t, "librarian"), ["school/basic/read"]);
  for (const bad of [[["role", "librarian"], ["reach", "year_group"], ["group", "basic"], ["act", "read"]], [["role", "pupil"], ["reach", "school"], ["group", "basic"], ["act", "read"]],
    [["role", "teacher"], ["reach", "school"], ["group", "additional"], ["act", "read"]], [["role", "teacher"], ["reach", "school"], ["group", "basic"]]]) {
    assert.equal((await a.post("/access/rules", bad)).status, 400, JSON.stringify(bad));
  }
});

test("screens: field groups are added, changed and removed (asked first)", async () => {
  const t = await school();
  const a = await admin(t);
  await a.post("/access/groups", [["label", "Names only"]]);
  assert.equal((await a.post("/access/groups/g_names_only", [["label", "Names only"], ["field", "given_name"]])).status, 303);
  const groups = async () => (await access.schoolAccess(pool, t.s.id)).field_groups;
  assert.deepEqual((await groups()).find((g) => g.key === "g_names_only").fields, ["given_name"]);
  assert.match(await (await a.post("/access/groups/g_names_only/remove")).text(), /Remove Names only\?/);
  assert.ok((await groups()).some((g) => g.key === "g_names_only"));
  await a.post("/access/groups/g_names_only/remove", [["confirm", "yes"]]);
  assert.ok(!(await groups()).some((g) => g.key === "g_names_only"));
  assert.equal((await a.post("/access/groups/basic/remove", [["confirm", "yes"]])).status, 409);
  assert.equal((await a.post("/access/groups/additional", [["label", "X"], ["field", "email"]])).status, 400);
  assert.doesNotMatch(await a.get("pupil-groups"), /data-group="additional"/);
});

test("screens: a field is added with who can see and change it, edited in the matrix, and removed (asked first)", async () => {
  const t = await school();
  const a = await admin(t);
  const r = await a.post("/access/fields", [["label", "House points"], ["kind", "number"], ["purpose", "House cup"], ["subject", ""], ["new:year_leader", "write"], ["new:teacher", "read"], ["new:guardian", "none"]]);
  assert.equal(r.headers.get("location"), `/school/${t.s.id}?section=pupil-fields&done=field_saved`);
  const [f] = await fields.additionalFields(pool, t.s.id);
  assert.deepEqual(f.roles, [{ role: "teacher", write: false }, { role: "year_leader", write: true }]);
  assert.equal(f.secure, false);
  const page = await a.get("pupil-fields");
  assert.match(page, new RegExp(`name="${f.key}:year_leader"[^>]*><option value="none">None</option><option value="read">See</option><option value="write" selected>`));
  assert.match(page, new RegExp(`name="${f.key}:guardian"[^>]*><option value="none" selected>None</option><option value="read">See</option></select>`));
  await a.post("/access/fields/matrix", [[`${f.key}:guardian`, "read"], [`${f.key}:teacher`, "write"]]);
  assert.deepEqual((await fields.additionalFields(pool, t.s.id))[0].roles, [{ role: "guardian", write: false }, { role: "teacher", write: true }]);
  await a.post(`/access/fields/${f.key}`, [["label", "Points"], ["purpose", "House cup"], ["subject", "DT"]]);
  assert.equal((await fields.additionalFields(pool, t.s.id))[0].label, "Points");
  await t.set("teacher", "p1", f.key, 2);
  assert.match(await (await a.post(`/access/fields/${f.key}/remove`)).text(), /1 pupil has a value/);
  await a.post(`/access/fields/${f.key}/remove`, [["confirm", "yes"]]);
  assert.equal((await fields.additionalFields(pool, t.s.id)).length, 0);
});

test("screens: year leaders are added and changed; teachers can use none of these screens", async () => {
  const t = await school();
  const a = await admin(t);
  assert.equal((await a.post("/year-leaders", [["person_id", t.p.leader], ["year", "7"], ["year", "8"]])).status, 303);
  assert.deepEqual((await leaders.yearLeaders(pool, t.s.id)).map((l) => l.years), [[7, 8]]);
  assert.match(await a.get("year-leaders"), new RegExp(`data-leader="${t.p.leader}"`));
  assert.equal((await a.post("/year-leaders", [["person_id", t.p.sci]])).status, 400, "no year ticked");
  const teacher = await admin(t, "teacher");
  for (const path of ["/access/rules", "/access/rules/teacher", "/access/groups", "/access/groups/basic", "/access/fields", "/access/fields/matrix", "/year-leaders"]) {
    assert.equal((await teacher.post(path)).status, 403, path);
  }
});

// --- the company design rules (docs/design/12-access-rules.md) ---------------------------------------

test("rule 20: a pupil is told, again, when a parent can see details the school keeps", async () => {
  const t = await school();
  const acc = t.accounts.p1.id;
  const status = () => pupilNoticeStatus(pool, acc);
  let st = await status();
  assert.match(st.parent_text, /progress and activity in the apps\.$|getting on in the apps\.$/);
  await tx((db) => markPupilNoticeSeen(db, acc, st));
  const f = await t.add("House points", [{ role: "teacher", write: true }]);
  assert.equal((await status()).needs_showing, false, "not open to parents, so nothing new to tell");
  await tx((db) => fields.setFieldMatrix(db, { schoolId: t.s.id, matrix: { [f.key]: [{ role: "teacher", write: true }, { role: "guardian" }] } }));
  st = await status();
  assert.equal(st.needs_showing, true);
  assert.match(st.parent_text, /also see some details your school keeps about you/);
  await tx((db) => markPupilNoticeSeen(db, acc, st));
  assert.equal((await status()).needs_showing, false);
  assert.equal((await pupilNoticeStatus(pool, t.accounts.p2.id)).parent_can_see, false, "no parent is linked to p2");
  // A parent who may not follow progress can still see an opened field, so the pupil is told that.
  await pool.query(`update guardianship set can_view_progress = false where pupil_person_id = $1`, [t.p.p1]);
  st = await status();
  assert.equal(st.parent_can_see, true);
  assert.match(st.parent_text, /can see some details your school keeps/);
  assert.doesNotMatch(st.parent_text, /progress|getting on/);
  // Parent access off: neither.
  await pool.query(`update school set parent_access = false where id = $1`, [t.s.id]);
  assert.equal((await status()).parent_can_see, false);
});

test("rule 21: the school export has every detail; a pupil's own download has those the school lets pupils see", async () => {
  const t = await school();
  const open = await t.add("House points", [{ role: "teacher", write: true }, { role: "pupil" }]);
  const hidden = await t.add("Concern", [{ role: "teacher", write: true }], { kind: "text" });
  await t.set("teacher", "p1", open.key, 4);
  await t.set("teacher", "p1", hidden.key, "Made-up note");
  await t.set("teacher", "p2", open.key, 9);
  const mine = await selfExport(pool, t.accounts.p1.id);
  assert.deepEqual(mine.pupil_details.map((d) => [d.person_id, d.label, d.value]), [[t.p.p1, "House points", 4]]);
  assert.doesNotMatch(JSON.stringify(mine), /Made-up note|Concern/);
  assert.match(mine.pupil_details_note, /Ask your school/);
  const all = (await schoolExport(pool, t.g)).pupil_details.filter((d) => d.person_id === t.p.p1);
  assert.deepEqual(all.map((d) => d.label).sort(), ["Concern", "House points"]);
  assert.equal((await rightsSummary(pool, t.p.p1)).holds.pupil_fields, 2);
});

test("rule 13: a pupil's details go with the pupil, and the audit log never has a value", async () => {
  const t = await school();
  const f = await t.add("Note", [{ role: "teacher", write: true }], { kind: "text" });
  await t.set("teacher", "p2", f.key, "Zebra-value");
  assert.equal((await one(`select count(*)::int c from pupil_detail where person_id = $1`, [t.p.p2])).c, 1);
  for (const who of ["p2", "teacher"]) await tx((db) => removePerson(db, t.p[who], { deleteLogin: async () => {} }));
  assert.equal((await one(`select count(*)::int c from pupil_detail where person_id = $1`, [t.p.p2])).c, 0);
  assert.equal((await one(`select count(*)::int c from audit_log where group_id = $1 and (before::text like '%Zebra%' or after::text like '%Zebra%')`, [t.g])).c, 0);
});

test("rule 15: one person changing many pupils' details is flagged once, and clearing many is an alert", async () => {
  const t = await school();
  const row = (target, action = "update", outcome = "ok") => audit(pool, { actorAccount: t.accounts.teacher.id, groupId: t.g, action: "pupil.field", targetType: "person", targetId: target, outcome, after: { field: "x", action } });
  const ids = Array.from({ length: 31 }, () => randomUUID());
  const flags = [];
  for (const id of ids) flags.push(await row(id));
  assert.deepEqual(flags.map((f, i) => f && [i + 1, f.flag]).filter(Boolean), [[25, "warn"]]);
  assert.equal(await row(ids[3]), null, "a pupil already counted");
  const cleared = [];
  for (const id of ids) cleared.push(await row(id, "delete"));
  assert.deepEqual(cleared.map((f, i) => f && [i + 1, f.flag]).filter(Boolean), [[31, "high"]]);
  assert.match(cleared[30].reason, /^details cleared for 31 pupils in 10 minutes by one person$/);
  assert.equal((await audit(pool, { action: "access.field.remove", after: { removed_values: 240 } })).flag, "high", "removing a field clears it for everyone");
});

test("rule 11: opening no fields to parents leaves what a linked parent sees today as it was", async () => {
  const t = await school(), off = await school({ mode: "off" });
  const shape = async (x) => { const r = await x.call("parent", "GET", "/v1/me/children"); return [r.status, r.body.children.length, Object.keys(r.body.children[0]).sort()]; };
  assert.deepEqual(await shape(t), await shape(off));
});
