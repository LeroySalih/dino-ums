// Test school (Leroy, Dec 11 2026): "BISAK (Test)" copies a real school's
// classes, class sizes, roles, apps and licensed classes with made-up people,
// never touches a real school, and can be re-run.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { mirrorTestSchool, compareTestSchool, resetTestSchool, testPersonId, GIVEN, FAMILY } = await import("../src/testschool.js");

let n = 0;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const rows = async (sql, p) => (await pool.query(sql, p)).rows;

/** A stand-in Keycloak that remembers users. */
function fakeKc() {
  const users = new Map();
  return {
    users,
    findUserByUsername: async (u) => [...users.values()].find((x) => x.username === u) ?? null,
    findUserByEmail: async (e) => [...users.values()].find((x) => x.email === e) ?? null,
    createUser: async (u) => { const id = randomUUID(); users.set(id, { ...u, id, enabled: true }); return id; },
    setEnabled: async (id, enabled) => { users.get(id).enabled = enabled; },
    setPassword: async (id, value) => { users.get(id).password = { value }; },
  };
}

/** A real-looking school: 3 classes, 1 admin-teacher, 1 teacher, 1 technician, 5 pupils, apps and a licence. */
async function realSchool() {
  const tag = `${++n}${Date.now() % 100000}`;
  const g = await one(`insert into "group" (kind, name, country_code) values ('school',$1,'SA') returning id`, [`Real ${tag}`]);
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification, pilot_until, rollout)
                       values ($1,$2,$3,'SA','verified','2027-06-30','pilot') returning *`, [g.id, `Real School ${tag}`, `real-${tag}`]);
  await pool.query(`insert into school_agreement (group_id, version, method, signer_name, signer_role, is_interim) values ($1,'v1','recorded','A Real Person','Principal',true)`, [g.id]);
  await pool.query(`insert into school_app (school_id, app_code) values ($1,'dino'), ($1,'db-sim')`, [s.id]);
  await pool.query(`insert into school_app (school_id, app_code, enabled) values ($1,'kerf-sabre',false)`, [s.id]);
  await pool.query(`insert into subscription (group_id, plan_code, status, billing_ref) values ($1,'school','active','x')`, [g.id]);
  const cls = [];
  for (const [code, yg] of [["26-10-DT", 10], ["26-11-DT", 11], ["26-9-CS", 9]]) {
    cls.push(await one(`insert into class (school_id, group_id, name, code, subject, year_group, academic_year, join_code)
                        values ($1,$2,$3,$3,'DT',$4,2026,$5) returning *`, [s.id, g.id, code, yg, `J${tag}${yg}`.slice(0, 12)]));
  }
  await pool.query(`insert into school_app_class_choice (school_id, app_code) values ($1,'db-sim')`, [s.id]);
  await pool.query(`insert into class_app_licence (class_id, app_code) values ($1,'db-sim')`, [cls[1].id]);
  const person = async (given, family, roles, classes = [], status = "active") => {
    const a = await one(`insert into account (keycloak_sub, email) values ($1,$2) returning id`, [randomUUID(), `${given}.${tag}@real.example`]);
    const p = await one(`insert into person (account_id, group_id, given_name, family_name, status) values ($1,$2,$3,$4,$5) returning id`, [a.id, g.id, given, family, status]);
    for (const r of roles) await pool.query(`insert into membership (person_id, school_id, role, status, year_group) values ($1,$2,$3,'active',$4)`, [p.id, s.id, r, r === "pupil" ? 10 : null]);
    for (const [c, role] of classes) await pool.query(`insert into class_member (class_id, person_id, role) values ($1,$2,$3)`, [c.id, p.id, role]);
    return p.id;
  };
  const head = await person("Realhead", "Truename", ["school_admin", "teacher"], [[cls[0], "teacher"]]);
  await pool.query(`insert into group_role (person_id, role) values ($1,'admin')`, [head]);
  await person("Realteach", "Truename", ["teacher"], [[cls[1], "teacher"], [cls[2], "teacher"]]);
  await person("Realtech", "Truename", ["technician"]);
  const pupils = [];
  for (let i = 0; i < 5; i++) pupils.push(await person(`Realpupil${i}`, "Truename", ["pupil"], [[cls[i % 2], "pupil"], ...(i < 2 ? [[cls[2], "pupil"]] : [])]));
  await person("Leaver", "Truename", ["pupil"], [], "left");
  return { group: g, school: s, classes: cls, head, pupils, tag };
}

async function run(fn) {
  const c = await pool.connect();
  try { await c.query("begin"); const r = await fn(c); await c.query("commit"); return r; }
  catch (e) { await c.query("rollback"); throw e; } finally { c.release(); }
}

before(async () => { await migrate({ log: () => {} }); });
after(async () => { await pool.end(); });

test("makes a test school with the same shape and made-up people only", async () => {
  const real = await realSchool();
  const kc = fakeKc();
  const code = `test-${real.tag}`;
  const r = await run((db) => mirrorTestSchool(db, { from: real.school.short_code, name: `Real (Test) ${real.tag}`, code, kc }));

  const t = await one(`select * from school where id = $1`, [r.school.id]);
  assert.equal(t.is_test, true);
  assert.equal(t.copied_from, real.school.id);
  assert.equal(t.verification, "verified");
  assert.equal(t.rollout, "pilot");
  assert.equal(String(t.pilot_until.getFullYear()), "2027");

  // Same shape: compare finds no differences.
  const cmp = await compareTestSchool(pool, code);
  assert.deepEqual(cmp.differences, []);
  assert.deepEqual(cmp.roles, { school_admin: 1, teacher: 2, technician: 1, pupil: 5 });
  assert.equal(cmp.classes, 3);

  // Apps (on and off), plan, agreement, licensed classes, group admin.
  assert.deepEqual((await rows(`select app_code, enabled from school_app where school_id = $1 order by 1`, [t.id])).map((x) => `${x.app_code}:${x.enabled}`),
    ["db-sim:true", "dino:true", "kerf-sabre:false"]);
  assert.equal((await one(`select plan_code from subscription where group_id = $1 and status = 'active'`, [t.group_id])).plan_code, "school");
  const ag = await one(`select * from school_agreement where group_id = $1`, [t.group_id]);
  assert.equal(ag.version, "v1");
  assert.equal(ag.signer_name, "Test school", "no real signer's name is copied");
  assert.deepEqual((await rows(`select c.code from class_app_licence l join class c on c.id = l.class_id where c.school_id = $1`, [t.id])).map((x) => x.code), ["26-11-DT"]);
  assert.ok(await one(`select 1 from school_app_class_choice where school_id = $1 and app_code = 'db-sim'`, [t.id]));
  assert.ok(await one(`select 1 from group_role where person_id = $1 and role = 'admin'`, [testPersonId(t.id, real.head)]));

  // New join codes (they are looked up across all schools).
  const codes = await rows(`select c.join_code from class c where c.school_id = $1`, [t.id]);
  for (const c of codes) assert.ok(!real.classes.some((rc) => rc.join_code === c.join_code));

  // Made-up people: names from the lists, no email, username logins with a password.
  const people = await rows(`select p.*, a.email, a.username from person p join account a on a.id = p.account_id where p.group_id = $1`, [t.group_id]);
  assert.equal(people.length, 8, "the leaver is not copied");
  for (const p of people) {
    assert.ok(GIVEN.includes(p.given_name) && FAMILY.includes(p.family_name), `${p.given_name} ${p.family_name} is made up`);
    assert.equal(p.email, null);
    assert.match(p.username, new RegExp(`^${code}\\.[a-z]{2}\\d+$`));
  }
  assert.equal(r.logins.length, 8);
  for (const l of r.logins) {
    assert.ok(!/Real|Truename/.test(JSON.stringify(l)), "no real name in the logins file");
    assert.ok(kc.users.size === 8 && [...kc.users.values()].some((u) => u.username === l.username && u.password.value === l.password));
  }
  const pupil = r.logins.find((l) => l.role === "pupil");
  const pm = await one(`select m.pupil_code, m.year_group from membership m join person p on p.id = m.person_id join account a on a.id = p.account_id
                        where a.username = $1 and m.role = 'pupil'`, [pupil.username]);
  assert.equal(`${code}.${pm.pupil_code}`, pupil.username, "pupils can sign in with the school ID too");
  assert.equal(pm.year_group, 10);
  assert.ok(r.logins.find((l) => l.role === "school_admin+teacher"));
});

test("re-running keeps logins and follows changes in the real school", async () => {
  const real = await realSchool();
  const kc = fakeKc();
  const code = `test-${real.tag}`;
  const args = { from: real.school.short_code, name: `Real (Test) ${real.tag}`, code, kc };
  await run((db) => mirrorTestSchool(db, args));
  const before = await rows(`select a.username, a.keycloak_sub from account a join person p on p.account_id = a.id join school s on s.group_id = p.group_id where s.short_code = $1 order by 1`, [code]);

  // The real school changes: a pupil leaves, a new class with a new pupil, a class is renamed away.
  await pool.query(`update membership set status = 'left' where person_id = $1`, [real.pupils[0]]);
  await pool.query(`update class_member set status = 'left' where person_id = $1`, [real.pupils[0]]);
  const nc = await one(`insert into class (school_id, group_id, name, code, join_code) values ($1,$2,'26-12-DT','26-12-DT',$3) returning id`,
    [real.school.id, real.school.group_id, `N${real.tag}`.slice(0, 12)]);
  const a = await one(`insert into account (keycloak_sub, email) values ($1,$2) returning id`, [randomUUID(), `new.${real.tag}@real.example`]);
  const np = await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Newreal','Truename') returning id`, [a.id, real.school.group_id]);
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'pupil','active')`, [np.id, real.school.id]);
  await pool.query(`insert into class_member (class_id, person_id, role) values ($1,$2,'pupil')`, [nc.id, np.id]);
  await pool.query(`delete from class_app_licence where class_id = $1`, [real.classes[1].id]);
  await pool.query(`update class set code = '26-9-CS-old', name = '26-9-CS-old' where id = $1`, [real.classes[2].id]);

  const r2 = await run((db) => mirrorTestSchool(db, args));
  assert.equal(r2.logins.length, 1, "only the new pupil gets a new login");
  assert.equal(r2.counts.people_left, 1);
  const cmp = await compareTestSchool(pool, code);
  assert.deepEqual(cmp.differences, []);

  const after = await rows(`select a.username, a.keycloak_sub from account a join person p on p.account_id = a.id join school s on s.group_id = p.group_id where s.short_code = $1 order by 1`, [code]);
  for (const b of before) assert.ok(after.some((x) => x.username === b.username && x.keycloak_sub === b.keycloak_sub), "existing logins kept");
  const left = testPersonId(r2.school.id, real.pupils[0]);
  assert.equal((await one(`select status from person where id = $1`, [left])).status, "left");
  const leftSub = (await one(`select a.keycloak_sub from person p join account a on a.id = p.account_id where p.id = $1`, [left])).keycloak_sub;
  assert.equal(kc.users.get(leftSub).enabled, false, "the leaver's test login is switched off");
  assert.equal((await one(`select status from class where school_id = $1 and code = '26-9-CS'`, [r2.school.id])).status, "archived");
  assert.equal((await rows(`select 1 from class_app_licence l join class c on c.id = l.class_id where c.school_id = $1`, [r2.school.id])).length, 0);
});

test("never writes to a real school, and refuses a test school as the source", async () => {
  const real = await realSchool();
  const other = await realSchool();
  const kc = fakeKc();
  await assert.rejects(run((db) => mirrorTestSchool(db, { from: real.school.short_code, name: "X", code: other.school.short_code, kc })), /real school/);
  await assert.rejects(run((db) => mirrorTestSchool(db, { from: real.school.short_code, name: "X", code: real.school.short_code, kc })), /must differ|real school/);
  const code = `test-${real.tag}`;
  await run((db) => mirrorTestSchool(db, { from: real.school.short_code, name: "X", code, kc }));
  await assert.rejects(run((db) => mirrorTestSchool(db, { from: code, name: "Y", code: `${code}-2`, kc })), /itself a test school/);
  await assert.rejects(run((db) => mirrorTestSchool(db, { from: other.school.short_code, name: "X", code, kc })), /copy of another school/);
  assert.equal((await one(`select count(*)::int n from person where group_id = $1`, [other.school.group_id])).n, 9, "the other real school is untouched");
});

test("skips a made-up name that a real person has", async () => {
  const real = await realSchool();
  const kc = fakeKc();
  // Give real people every list name with one family name, so that family is never used.
  const fam = FAMILY[0];
  for (const g of GIVEN) {
    const a = await one(`insert into account (keycloak_sub, email) values ($1,$2) returning id`, [randomUUID(), `${g}.${real.tag}.x@real.example`]);
    await pool.query(`insert into person (account_id, group_id, given_name, family_name, status) values ($1,$2,$3,$4,'left')`, [a.id, real.school.group_id, g, fam]);
  }
  const r = await run((db) => mirrorTestSchool(db, { from: real.school.short_code, name: "X", code: `test-${real.tag}`, kc }));
  for (const l of r.logins) assert.ok(!l.name.endsWith(` ${fam}`), `${l.name} is not a real person's name`);
});

test("reset empties the test school and adds just the given logins and one class", async () => {
  const real = await realSchool();
  const kc = fakeKc();
  const code = `test-${real.tag}`;
  const t = (await run((db) => mirrorTestSchool(db, { from: real.school.short_code, name: "X", code, kc }))).school;
  // A member of staff who is in the real school too, with one login: their login must survive.
  const staffAcc = await one(`insert into account (keycloak_sub, email) values ($1,$2) returning id, keycloak_sub`, [randomUUID(), `staff.${real.tag}@real.example`]);
  await pool.query(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Staffy','Realname')`, [staffAcc.id, real.school.group_id]);
  const sp = await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Staffy','Realname') returning id`, [staffAcc.id, t.group_id]);
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'teacher','active')`, [sp.id, t.id]);
  const oldSubs = (await rows(`select a.keycloak_sub from account a join person p on p.account_id = a.id where p.group_id = $1 and a.id <> $2`, [t.group_id, staffAcc.id])).map((x) => x.keycloak_sub);
  assert.equal(oldSubs.length, 8);

  const people = [
    { email: `staff.${real.tag}@real.example`, role: "school_admin" },
    { email: `t01.${real.tag}@bisak-test.org`, role: "teacher" },
    { email: `p01.${real.tag}@bisak-test.org`, role: "pupil" },
  ];
  // Never a real school.
  await assert.rejects(run((db) => resetTestSchool(db, { code: real.school.short_code, people, className: "26-6H", kc })), /real school/);

  const r = await run((db) => resetTestSchool(db, { code, people, className: "26-6H", kc }));
  assert.equal(r.counts.people_deleted, 9);
  assert.equal(r.counts.logins_deleted, 8, "the shared login is kept");
  assert.deepEqual(r.deleteLogins.sort(), oldSubs.sort());

  const cls = await rows(`select * from class where school_id = $1`, [t.id]);
  assert.deepEqual(cls.map((c) => c.code), ["26-6H"]);
  assert.deepEqual((await rows(`select app_code from class_app_licence where class_id = $1`, [cls[0].id])).map((x) => x.app_code), ["db-sim"],
    "the class is covered by apps that choose their classes");
  const members = await rows(`select a.email, m.role, m.pupil_code, p.given_name from membership m join person p on p.id = m.person_id
                               join account a on a.id = p.account_id where m.school_id = $1 and m.status = 'active' order by m.role`, [t.id]);
  assert.deepEqual(members.map((m) => `${m.role}:${m.email}`).sort(), people.map((p) => `${p.role}:${p.email}`).sort());
  assert.equal(members.find((m) => m.role === "pupil").pupil_code, `p01.${real.tag}`);
  assert.equal(members.find((m) => m.role === "school_admin").given_name, "Staffy", "an existing login keeps its name");
  const places = await rows(`select a.email, cm.role from class_member cm join person p on p.id = cm.person_id join account a on a.id = p.account_id
                              where cm.class_id = $1 order by cm.role`, [cls[0].id]);
  assert.deepEqual(places.map((x) => `${x.role}:${x.email}`), [`pupil:p01.${real.tag}@bisak-test.org`, `teacher:t01.${real.tag}@bisak-test.org`]);
  assert.equal((await one(`select count(*)::int n from person where group_id = $1`, [t.group_id])).n, 3);
  assert.equal((await one(`select count(*)::int n from account where id = $1`, [staffAcc.id])).n, 1);
  assert.ok(await one(`select 1 from group_role gr join person p on p.id = gr.person_id where p.group_id = $1 and p.account_id = $2 and gr.role = 'admin'`, [t.group_id, staffAcc.id]));

  // New logins get a password; the existing one is left alone.
  const staffLogin = r.logins.find((l) => l.role === "school_admin");
  assert.match(staffLogin.password, /existing/);
  for (const l of r.logins.filter((x) => x.role !== "school_admin")) {
    const u = [...kc.users.values()].find((x) => x.email === l.email);
    assert.equal(u.password.value, l.password);
    assert.equal(u.username, l.email);
  }
  // Apps, plan and agreement stay; the real school is untouched.
  assert.ok(await one(`select 1 from school_app where school_id = $1 and app_code = 'dino' and enabled`, [t.id]));
  assert.ok(await one(`select 1 from subscription where group_id = $1 and status = 'active'`, [t.group_id]));
  assert.equal((await one(`select count(*)::int n from person where group_id = $1`, [real.school.group_id])).n, 10);
  assert.equal((await one(`select count(*)::int n from class where school_id = $1`, [real.school.id])).n, 3);

  // Running it again works: the people from the first reset go, and logins only they used are deleted.
  const r2 = await run((db) => resetTestSchool(db, { code, people: people.slice(1), className: "26-6H", kc }));
  assert.equal(r2.counts.people_deleted, 3);
  assert.equal(r2.counts.logins_deleted, 2);

  // A later sync makes the reset people 'left' but never switches off a login used elsewhere.
  kc.users.set(staffAcc.keycloak_sub, { id: staffAcc.keycloak_sub, enabled: true });
  await run((db) => resetTestSchool(db, { code, people: [people[0]], className: "26-6H", kc }));
  await run((db) => mirrorTestSchool(db, { from: real.school.short_code, name: "X", code, kc }));
  assert.equal(kc.users.get(staffAcc.keycloak_sub).enabled, true, "the shared login still works");
});

test("reset keeps the Keycloak user of an email that was already a login in the test school", async () => {
  // Leroy, Dec 11 2026: t01 had been made in /admin before the reset; the reset deleted its old
  // account, found its Keycloak user by email, reused it, then deleted it after the commit.
  const real = await realSchool();
  const kc = fakeKc();
  const code = `test-${real.tag}`;
  const t = (await run((db) => mirrorTestSchool(db, { from: real.school.short_code, name: "X", code, kc }))).school;
  const email = `t01.${real.tag}@bisak-test.org`;
  const sub = await kc.createUser({ username: email, email, password: { value: "old" } });
  const acc = await one(`insert into account (keycloak_sub, email) values ($1,$2) returning id`, [sub, email]);
  const p = await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Tess','Kestrel') returning id`, [acc.id, t.group_id]);
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'teacher','active')`, [p.id, t.id]);

  const r = await run((db) => resetTestSchool(db, { code, people: [{ email, role: "teacher" }], className: "26-6H", kc }));
  assert.ok(!r.deleteLogins.includes(sub), "the re-added login's Keycloak user is not deleted");
  const now = await one(`select a.keycloak_sub from account a where a.email = $1`, [email]);
  assert.equal(now.keycloak_sub, sub);
  const login = r.logins.find((l) => l.email === email);
  assert.equal(kc.users.get(sub).password.value, login.password, "it gets a new password, written to the logins file");
  assert.notEqual(login.password, "old");
});
