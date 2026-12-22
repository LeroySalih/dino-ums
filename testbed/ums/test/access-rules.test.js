// Pupil data access rules (Leroy, Dec 17 2026; src/access.js, migration 024).
// Field-level rules per school (role + which pupils + field group + actions),
// deny by default, "restricted" for fields a person may not read, the overlap
// with what the school approved for the app, and the off/shadow/on switch.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { adminOp } = await import("../src/admin.js");
const access = await import("../src/access.js");
const { _setFieldKeys, newKey } = await import("../src/fieldcrypt.js");
const { schoolExport: groupExport } = await import("../src/exports.js");

let n = 0;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const APP = "dino";
// What apps already using UMS ask for and were approved for by the migration.
const STD = [{ field_group: "basic", actions: ["read"] }, { field_group: "sign_in", actions: ["read"] }];

before(async () => { await migrate({ log: () => {} }); });
after(async () => { await pool.end(); });

const account = ({ admin = false } = {}) => one(`insert into account (keycloak_sub, email, is_platform_admin) values ($1,$2,$3) returning *`,
  [randomUUID(), `ar${++n}-${Date.now()}@example.test`, admin]);

/**
 * A school with two classes. 7A: teacher T, pupils P1 and P2 (P2 has no
 * email). 7B: pupil P3. Plus a school admin, a technician, and the app
 * switched on (so it has the carried-over approval: basic and sign_in, read).
 */
async function school() {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'SA') returning id`, [`AR group ${++n}`])).id;
  // A school from before new schools started on (migration 026): rules off,
  // so the tests can walk it off -> shadow -> on.
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification, rollout, access_rules)
    values ($1,$2,$3,'SA','verified','pilot','off') returning *`, [g, `AR School ${n}`, `ar-${n}-${Date.now()}`]);
  const cls = async (code) => one(`insert into class (school_id, group_id, name, code, join_code, join_policy) values ($1,$2,$3,$3,$4,'open') returning *`,
    [s.id, g, code, `AR${String(++n).padStart(5, "0")}${Date.now() % 1000}`]);
  const a = await cls("7A"), b = await cls("7B");
  const person = async (role, classRow, { email = true } = {}) => {
    const acc = await one(`insert into account (keycloak_sub, email, username) values ($1,$2,$3) returning *`,
      [randomUUID(), email ? `ap${++n}-${Date.now()}@example.test` : null, email ? null : `user${n}x${Date.now()}`]);
    const id = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Sam','Testpupil') returning id`, [acc.id, g])).id;
    await pool.query(`insert into membership (person_id, school_id, role, status, started_at, pupil_code) values ($1,$2,$3,'active',now(),$4)`,
      [id, s.id, role, role === "pupil" ? `P${++n}x${Date.now()}` : null]);
    if (classRow) await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,$3,'active')`, [classRow.id, id, role]);
    return id;
  };
  const people = {
    teacher: await person("teacher", a), p1: await person("pupil", a), p2: await person("pupil", a, { email: false }),
    p3: await person("pupil", b), admin: await person("school_admin"), tech: await person("technician"),
  };
  // The admin also gets a stand-in for school_app being switched on after the migration ran.
  await pool.query(`insert into school_app (school_id, app_code) values ($1,$2) on conflict do nothing`, [s.id, APP]);
  await pool.query(`insert into school_app_scope (school_id, app_code, group_key, actions) select $1, $2, k, '{read}' from unnest(array['basic','sign_in']) k on conflict do nothing`, [s.id, APP]);
  return { groupId: g, school: s, a, b, people };
}

/** The roster rows /v1/classes/:id/members builds before the rules. */
async function roster(cls) {
  return (await pool.query(
    `select p.id as person_id, p.given_name, p.family_name, cm.role, a.email, a.username, m.pupil_code
       from class_member cm join person p on p.id = cm.person_id join account a on a.id = p.account_id
       left join membership m on m.person_id = p.id and m.school_id = $2 and m.role = 'pupil' and m.status = 'active'
      where cm.class_id = $1 and cm.status = 'active' order by cm.role desc, p.id`, [cls.id, cls.school_id])).rows;
}
const ctx = (personId, aud = APP) => ({ sub: personId, aud });
const fields = (m) => [...m.entries()].map(([k, v]) => `${k}:${[...v].sort().join("+")}`).sort();

test("a new school gets the default field groups and rules, and starts with the rules on (GDPR rule 3)", async () => {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'SA') returning id`, [`AR group ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code) values ($1,$2,$3,'SA') returning *`, [g, `AR New ${n}`, `arn-${n}-${Date.now()}`]);
  const a = await access.schoolAccess(pool, s.id);
  assert.equal(a.mode, "on");
  assert.deepEqual(a.field_groups.map((g) => g.key), ["academic", "additional", "basic", "identity", "sensitive", "sign_in"]);
  // Leroy (Dec 17): by default everybody sees a class, a first name and an initial.
  assert.deepEqual(a.field_groups.find((g) => g.key === "basic").fields, ["given_name", "family_initial"]);
  assert.deepEqual(a.field_groups.find((g) => g.key === "identity").fields, ["family_name", "email", "pupil_code"]);
  assert.ok(!a.rules.some((r) => r.field_group === "identity"), "no default rule reaches full names or contact details");
  // ...but teachers see usernames, to help pupils sign in (Leroy, Dec 17).
  assert.deepEqual(a.field_groups.find((g) => g.key === "sign_in").fields, ["username"]);
  assert.deepEqual(a.field_groups.find((g) => g.key === "sensitive").fields, ["learning_support_plan"]);
  assert.equal(a.fields.find((f) => f.key === "learning_support_plan").encrypted, true);
  assert.deepEqual(a.rules.map((r) => `${r.role}/${r.reach}/${r.field_group}/${r.actions.join("+")}`), [
    "school_admin/school/academic/create+read+update+delete",
    "school_admin/school/basic/create+read+update+delete",
    "school_admin/school/sensitive/create+read+update+delete",
    "school_admin/school/sign_in/update",
    "teacher/own_classes/academic/read",
    "teacher/own_classes/basic/create+read",
    "teacher/own_classes/sign_in/read+update",
    "year_leader/year_group/academic/read",
    "year_leader/year_group/basic/read",
    "year_leader/year_group/sign_in/read",
  ]);
  assert.ok(a.fields.every((f) => !f.in_no_group));
});

test("a teacher reaches only their own classes' pupils; a school admin reaches the whole school; others nobody", async () => {
  const { school: s, people: p } = await school();
  const ids = [p.p1, p.p2, p.p3];
  const t = await access.pupilAccess(pool, { personId: p.teacher, schoolId: s.id, appCode: APP, pupilIds: ids });
  assert.deepEqual([...t.keys()].sort(), [p.p1, p.p2].sort());
  assert.deepEqual(fields(t.get(p.p1)), ["family_initial:read", "given_name:read", "username:read"]);
  const ad = await access.pupilAccess(pool, { personId: p.admin, schoolId: s.id, appCode: APP, pupilIds: ids });
  assert.deepEqual([...ad.keys()].sort(), ids.sort());
  // The app is approved for read only, so the admin's create/update/delete are cut away.
  assert.deepEqual(fields(ad.get(p.p3)), ["family_initial:read", "given_name:read"]);
  const tech = await access.pupilAccess(pool, { personId: p.tech, schoolId: s.id, appCode: APP, pupilIds: ids });
  assert.equal(tech.size, 0, "deny by default: no rule for technicians");
});

test("the app gets only the overlap of the person's rules and what the school approved for it", async () => {
  const { school: s, people: p } = await school();
  const admin = await account({ admin: true });
  // Put email in the academic group (teachers may read it); the app is approved for basic only.
  await adminOp("admin.access.field_group", { accountId: admin.id, params: { id: s.id, key: "academic" }, body: { fields: ["email"] } });
  let t = await access.pupilAccess(pool, { personId: p.teacher, schoolId: s.id, appCode: APP, pupilIds: [p.p1] });
  assert.ok(!t.get(p.p1).has("email"), "the teacher may read academic, but the app is not approved for it");
  // Approval can't go beyond what the app asked for.
  await assert.rejects(adminOp("admin.access.app_approval", { accountId: admin.id, params: { id: s.id, code: APP }, body: { scopes: [{ field_group: "academic", actions: ["read"] }] } }),
    (e) => e.status === 400 && /has not asked/.test(e.message));
  await adminOp("admin.access.app_scopes", { accountId: admin.id, params: { code: APP }, body: { scopes: [...STD, { field_group: "academic", actions: ["read"] }] } });
  // Asking for more changes nothing until the school approves it.
  t = await access.pupilAccess(pool, { personId: p.teacher, schoolId: s.id, appCode: APP, pupilIds: [p.p1] });
  assert.ok(!t.get(p.p1).has("email"));
  const view = await adminOp("admin.read.access", { accountId: admin.id, params: { id: s.id } });
  assert.equal(view.apps.find((x) => x.code === APP).waiting, true);
  await adminOp("admin.access.app_approval", { accountId: admin.id, params: { id: s.id, code: APP }, body: { scopes: [...STD, { field_group: "academic", actions: ["read"] }] } });
  t = await access.pupilAccess(pool, { personId: p.teacher, schoolId: s.id, appCode: APP, pupilIds: [p.p1] });
  assert.deepEqual([...t.get(p.p1).get("email")], ["read"]);
  // Another app the school never approved sees nothing.
  const other = await access.pupilAccess(pool, { personId: p.teacher, schoolId: s.id, appCode: "kerf-sabre", pupilIds: [p.p1] });
  assert.equal(other.size, 0);
  // Put the shared app's request back for the other tests.
  await adminOp("admin.access.app_scopes", { accountId: admin.id, params: { code: APP }, body: { scopes: STD } });
});

test("restricted looks the same whether the value is empty or not, and the row lists it", () => {
  const keys = ["given_name", "email", "username"];
  const allowed = new Map([["given_name", new Set(["read"])]]);
  const withEmail = access.restrictRow({ person_id: "x", role: "pupil", given_name: "Sam", email: "a@b.test", username: null }, keys, allowed);
  const noEmail = access.restrictRow({ person_id: "y", role: "pupil", given_name: "Sam", email: null, username: "sam1" }, keys, allowed);
  assert.equal(withEmail.email, "restricted");
  assert.equal(noEmail.email, "restricted");
  assert.equal(withEmail.username, "restricted");
  assert.equal(noEmail.username, "restricted");
  assert.deepEqual(withEmail.restricted, noEmail.restricted);
  assert.equal(withEmail.given_name, "Sam");
  // A field in no rule's reach at all (allowed = undefined) is restricted too.
  assert.equal(access.restrictRow({ given_name: "Sam" }, keys, undefined).given_name, "restricted");
});

test("roster: off returns today's roster, shadow logs ids only and returns today's, on filters", async () => {
  const { school: s, a, people: p } = await school();
  const admin = await account({ admin: true });
  const members = await roster(a);

  let r = await access.rosterThroughRules(pool, { ctx: ctx(p.teacher), schoolId: s.id, members });
  assert.equal(r.mode, "off");
  assert.deepEqual(r.members, members);

  await adminOp("admin.access.mode", { accountId: admin.id, params: { id: s.id }, body: { mode: "shadow" } });
  const logs = [];
  r = await access.rosterThroughRules(pool, { ctx: ctx(p.teacher), schoolId: s.id, members, log: (l) => logs.push(l) });
  assert.deepEqual(r.members, members, "shadow still returns today's answer");
  assert.equal(logs.length, 2, "one line per pupil whose answer differs");
  for (const l of logs) {
    assert.match(l, /would_restrict=family_name,email,pupil_code$/);
    assert.doesNotMatch(l, /Sam|Testpupil|@example/, "ids and field names only");
  }

  await adminOp("admin.access.mode", { accountId: admin.id, params: { id: s.id }, body: { mode: "on" } });
  r = await access.rosterThroughRules(pool, { ctx: ctx(p.teacher), schoolId: s.id, members });
  const pupils = r.members.filter((m) => m.role === "pupil");
  assert.equal(pupils.length, 2);
  for (const m of pupils) {
    assert.equal(m.given_name, "Sam");
    assert.equal(m.family_initial, "T");
    assert.equal(m.family_name, "restricted");
    assert.equal(m.email, "restricted");
    assert.notEqual(m.username, "restricted", "teachers see usernames");
    assert.equal(m.pupil_code, "restricted");
    assert.deepEqual(m.restricted, ["family_name", "email", "pupil_code", "learning_support_plan"]);
  }
  assert.deepEqual(r.members.filter((m) => m.role !== "pupil"), members.filter((m) => m.role !== "pupil"), "staff rows unchanged");

  // Through an app the school never approved, the pupils drop out.
  r = await access.rosterThroughRules(pool, { ctx: ctx(p.teacher, "kerf-sabre"), schoolId: s.id, members });
  assert.equal(r.members.filter((m) => m.role === "pupil").length, 0);
});

test("on with the defaults: a first name and family initial, and usernames for teachers", async () => {
  const { school: s, a, people: p } = await school();
  const admin = await account({ admin: true });
  const members = await roster(a);
  await adminOp("admin.access.mode", { accountId: admin.id, params: { id: s.id }, body: { mode: "on" } });
  for (const who of [p.teacher, p.admin]) {
    const r = await access.rosterThroughRules(pool, { ctx: ctx(who), schoolId: s.id, members });
    const pupils = r.members.filter((m) => m.role === "pupil");
    assert.equal(pupils.length, 2, "7A's two pupils");
    for (const m of pupils) {
      assert.equal(m.given_name, "Sam");
      assert.equal(m.family_initial, "T");
      assert.deepEqual(m.restricted, who === p.teacher ? ["family_name", "email", "pupil_code", "learning_support_plan"]
        : ["family_name", "email", "username", "pupil_code", "learning_support_plan"]);
    }
    assert.deepEqual(r.members.filter((m) => m.role !== "pupil"), members.filter((m) => m.role !== "pupil"));
  }
});

test("fail closed: when the check breaks, on refuses and shadow returns today's", async () => {
  const { school: s, a, people: p } = await school();
  const admin = await account({ admin: true });
  const members = await roster(a);
  const broken = { query: async (sql, params) => (/access_rules from school/.test(sql) ? pool.query(sql, params) : Promise.reject(new Error("db down"))) };
  await adminOp("admin.access.mode", { accountId: admin.id, params: { id: s.id }, body: { mode: "on" } });
  await assert.rejects(access.rosterThroughRules(broken, { ctx: ctx(p.teacher), schoolId: s.id, members }),
    (e) => e.status === 503 && e.code === "access_check_failed");
  await adminOp("admin.access.mode", { accountId: admin.id, params: { id: s.id }, body: { mode: "shadow" } });
  const logs = [];
  const r = await access.rosterThroughRules(broken, { ctx: ctx(p.teacher), schoolId: s.id, members, log: (l) => logs.push(l) });
  assert.deepEqual(r.members, members);
  assert.match(logs[0], /check failed/);
});

test("rules: several roles add together; an archived role's rules stop counting", async () => {
  const { school: s, people: p } = await school();
  const admin = await account({ admin: true });
  // The teacher is also the school's technician; give technicians the whole school, names only.
  await pool.query(`insert into membership (person_id, school_id, role, status, started_at) values ($1,$2,'technician','active',now())`, [p.teacher, s.id]);
  await adminOp("admin.access.field_group", { accountId: admin.id, params: { id: s.id, key: "names" }, body: { label: "Names", fields: ["given_name"] } });
  const cur = (await access.schoolAccess(pool, s.id)).rules.map(({ role_label, ...r }) => r);
  await adminOp("admin.access.rules", { accountId: admin.id, params: { id: s.id }, body: { rules: [...cur, { role: "technician", reach: "school", field_group: "names", actions: ["read"] }] } });
  await adminOp("admin.access.app_scopes", { accountId: admin.id, params: { code: APP }, body: { scopes: [...STD, { field_group: "names", actions: ["read"] }] } });
  await adminOp("admin.access.app_approval", { accountId: admin.id, params: { id: s.id, code: APP }, body: { scopes: [...STD, { field_group: "names", actions: ["read"] }] } });
  let t = await access.pupilAccess(pool, { personId: p.teacher, schoolId: s.id, appCode: APP, pupilIds: [p.p1, p.p3] });
  assert.equal(t.get(p.p1).size, 3, "own class: basic and sign_in");
  assert.deepEqual(fields(t.get(p.p3)), ["given_name:read"], "other class: names only, through the technician rule");
  const mine = await access.myAccess(pool, { personId: p.teacher, appCode: APP });
  assert.deepEqual(mine[0].rules.map((r) => `${r.role}/${r.reach}/${r.field_group}`), ["teacher/own_classes/basic", "teacher/own_classes/sign_in", "technician/school/names"]);
  // Archive the technician role at the school: its rule no longer counts.
  await tx((db) => db.query(`update school_role set archived_at = now() where school_id = $1 and role = 'technician'`, [s.id]));
  t = await access.pupilAccess(pool, { personId: p.teacher, schoolId: s.id, appCode: APP, pupilIds: [p.p3] });
  assert.equal(t.size, 0);
  await adminOp("admin.access.app_scopes", { accountId: admin.id, params: { code: APP }, body: { scopes: STD } });
});

test("rule and group checks refuse bad input, and every change is audited", async () => {
  const { school: s } = await school();
  const admin = await account({ admin: true });
  const call = (action, params, body) => adminOp(action, { accountId: admin.id, params: { id: s.id, ...params }, body });
  await assert.rejects(call("admin.access.mode", {}, { mode: "maybe" }), (e) => e.status === 400);
  await assert.rejects(call("admin.access.rules", {}, { rules: [{ role: "nobody", reach: "school", field_group: "basic", actions: ["read"] }] }), /no role nobody/);
  await assert.rejects(call("admin.access.rules", {}, { rules: [{ role: "teacher", reach: "year", field_group: "basic", actions: ["read"] }] }), /reach must be/);
  await assert.rejects(call("admin.access.rules", {}, { rules: [{ role: "teacher", reach: "school", field_group: "nope", actions: ["read"] }] }), /no field group/);
  await assert.rejects(call("admin.access.rules", {}, { rules: [{ role: "teacher", reach: "school", field_group: "basic", actions: ["peek"] }] }), /actions must be/);
  await assert.rejects(call("admin.access.field_group", { key: "basic" }, { fields: ["shoe_size"] }), /pupil field keys/);
  await assert.rejects(call("admin.access.field_group.remove", { key: "basic" }), (e) => e.status === 409);
  await assert.rejects(call("admin.access.field_group", { key: "sensitive" }, { fields: ["email"] }), /Only encrypted fields can be sensitive/);
  await call("admin.access.field_group", { key: "extra" }, { label: "Extra", fields: ["email"] });
  await call("admin.access.field_group.remove", { key: "extra" });
  await call("admin.access.rules", {}, { rules: [] });
  assert.equal((await access.schoolAccess(pool, s.id)).rules.length, 0, "a school can clear its rules: nobody gets anything");
  const rows = (await pool.query(`select action, outcome from audit_log where target_id = $1 and action like 'access.%' order by id`, [s.id])).rows;
  assert.deepEqual(rows.map((r) => r.action), ["access.field_group", "access.field_group.remove", "access.rules"]);
  const refused = (await pool.query(`select count(*)::int as c from audit_log where target_id = $1 and action like 'admin.access.%' and outcome = 'refused'`, [s.id])).rows[0].c;
  assert.equal(refused, 8);
});

test("the migration approved existing apps for reading basic fields where the school had them switched on", async () => {
  const rows = (await pool.query(`select app_code, group_key, actions from app_scope where app_code in ('dino','ums','ums-admin') order by app_code`)).rows;
  assert.deepEqual(rows.map((r) => `${r.app_code}/${r.group_key}/${r.actions.join("+")}`), ["dino/basic/read", "dino/sign_in/read"]);
});

// --- On Learning Support Plan: the first sensitive, encrypted field (Leroy, Dec 17 2026) ------

const LSP = "learning_support_plan";
async function lspSchool() {
  const sc = await school();
  const admin = await account({ admin: true });
  const call = (action, params, body) => adminOp(action, { accountId: admin.id, params, body });
  // Through a test app that asks for sensitive, approved at this school only.
  const app = `lsp${++n}x${Date.now()}`;
  await pool.query(`insert into app (code, name, keycloak_client_id, approved) values ($1,$1,$1,true)`, [app]);
  await pool.query(`insert into school_app (school_id, app_code) values ($1,$2)`, [sc.school.id, app]);
  const all = [{ field_group: "basic", actions: ["read"] }, { field_group: "sensitive", actions: ["create", "read", "update", "delete"] }];
  await call("admin.access.app_scopes", { code: app }, { scopes: all });
  await call("admin.access.app_approval", { id: sc.school.id, code: app }, { scopes: all });
  await call("admin.access.mode", { id: sc.school.id }, { mode: "on" });
  const as = (who) => ({ sub: sc.people[who], aud: app, grp: sc.groupId, acct: null });
  return { ...sc, app, call, as };
}

test("On Learning Support Plan: a school admin sets it; it is sealed in the database; the audit keeps no value", async () => {
  _setFieldKeys(newKey("t1"));
  const { as, people: p } = await lspSchool();
  let r = await tx((db) => access.setPupilField(db, { ctx: as("admin"), personId: p.p1, field: LSP, value: true }));
  assert.equal(r.action, "create");
  const stored = await one(`select value from pupil_detail where person_id = $1 and field_key = $2`, [p.p1, LSP]);
  assert.match(stored.value, /^v1:t1:/);
  assert.ok(!stored.value.includes("true"));
  r = await tx((db) => access.setPupilField(db, { ctx: as("admin"), personId: p.p1, field: LSP, value: false }));
  assert.equal(r.action, "update");
  const audits = (await pool.query(`select after from audit_log where target_id = $1 and action = 'pupil.field' order by id`, [p.p1])).rows;
  assert.deepEqual(audits.map((a) => a.after), [{ field: LSP, action: "create" }, { field: LSP, action: "update" }]);
  r = await tx((db) => access.setPupilField(db, { ctx: as("admin"), personId: p.p1, field: LSP, value: null }));
  assert.equal(r.action, "delete");
  assert.equal((await pool.query(`select 1 from pupil_detail where person_id = $1`, [p.p1])).rowCount, 0);
  _setFieldKeys(null);
});

test("On Learning Support Plan: teachers can't set or see it by default; refusals are audited", async () => {
  _setFieldKeys(newKey("t1"));
  const { as, a, school: s, people: p } = await lspSchool();
  await tx((db) => access.setPupilField(db, { ctx: as("admin"), personId: p.p1, field: LSP, value: true }));
  await assert.rejects(tx((db) => access.setPupilField(db, { ctx: as("teacher"), personId: p.p1, field: LSP, value: false, auditDb: pool })),
    (e) => e.status === 403);
  assert.equal((await pool.query(`select 1 from audit_log where target_id = $1 and action = 'pupil.field' and outcome = 'refused'`, [p.p1])).rowCount, 1);
  const members = await roster(a);
  const t = await access.rosterThroughRules(pool, { ctx: as("teacher"), schoolId: s.id, members });
  for (const m of t.members.filter((x) => x.role === "pupil")) {
    assert.equal(m[LSP], "restricted", "the same for P1 (true) and P2 (no value)");
    assert.ok(m.restricted.includes(LSP));
  }
  const ad = await access.rosterThroughRules(pool, { ctx: as("admin"), schoolId: s.id, members });
  assert.equal(ad.members.find((m) => m.person_id === p.p1)[LSP], true);
  assert.equal(ad.members.find((m) => m.person_id === p.p2)[LSP], null);
  // The site's usual apps (approved for basic only) see it restricted, even as school admin.
  const viaDino = await access.rosterThroughRules(pool, { ctx: { ...as("admin"), aud: APP }, schoolId: s.id, members });
  assert.equal(viaDino.members.find((m) => m.person_id === p.p1)[LSP], "restricted");
  _setFieldKeys(null);
});

test("On Learning Support Plan: off or shadow never shows it or lets it be set; bad values refused", async () => {
  _setFieldKeys(newKey("t1"));
  const { as, call, a, school: s, people: p } = await lspSchool();
  await assert.rejects(tx((db) => access.setPupilField(db, { ctx: as("admin"), personId: p.p1, field: LSP, value: "yes" })), (e) => e.status === 400);
  await assert.rejects(tx((db) => access.setPupilField(db, { ctx: as("admin"), personId: p.p1, field: "email", value: "x@example.test" })), (e) => e.status === 404);
  await tx((db) => access.setPupilField(db, { ctx: as("admin"), personId: p.p1, field: LSP, value: true }));
  const members = await roster(a);
  for (const mode of ["off", "shadow"]) {
    await call("admin.access.mode", { id: s.id }, { mode });
    const r = await access.rosterThroughRules(pool, { ctx: as("admin"), schoolId: s.id, members, log: () => {} });
    assert.ok(r.members.every((m) => !(LSP in m)), `${mode}: not in the roster`);
    await assert.rejects(tx((db) => access.setPupilField(db, { ctx: as("admin"), personId: p.p1, field: LSP, value: false })), (e) => e.code === "access_rules_off");
  }
  _setFieldKeys(null);
});

test("On Learning Support Plan: without the key, a reader gets 503 (fail closed); the school export opens it", async () => {
  _setFieldKeys(newKey("t1"));
  const { as, a, school: s, groupId, people: p } = await lspSchool();
  await tx((db) => access.setPupilField(db, { ctx: as("admin"), personId: p.p1, field: LSP, value: true }));
  const ex = await groupExport(pool, groupId);
  assert.deepEqual(ex.pupil_details.map((d) => [d.person_id, d.field, d.value]), [[p.p1, LSP, true]]);
  _setFieldKeys("");
  const members = await roster(a);
  await assert.rejects(access.rosterThroughRules(pool, { ctx: as("admin"), schoolId: s.id, members }), (e) => e.code === "access_check_failed");
  // Someone who may not read it is not affected by the missing key.
  const t = await access.rosterThroughRules(pool, { ctx: as("teacher"), schoolId: s.id, members });
  assert.equal(t.members.find((m) => m.person_id === p.p1)[LSP], "restricted");
  _setFieldKeys(null);
});
