// Admin "remove person" (src/removal.js), against a throwaway *_test database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const su = await import("../src/signup.js");
const { planRemoval, removePerson } = await import("../src/removal.js");

let n = 0;
const sess = { kind: "teacher", app_code: "material-shop", country_code: "SA", birth_year_month: null };
const user = () => ({ sub: randomUUID(), email: `rm${++n}-${Date.now()}@example.test`, email_verified: true, given_name: "Rami", family_name: "Test" });
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const exists = async (table, id) => (await pool.query(`select 1 from ${table} where id = $1`, [id])).rowCount === 1;

async function soloTeacher() {
  const u = user();
  const r = await tx((db) => su.completeSignup(db, { session: sess, user: u }));
  const pe = await one(`select id from person where account_id = $1`, [r.account_id]);
  return { ...r, sub: u.sub, personId: pe.id };
}

async function school() {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school', $1, 'SA') returning id`, [`Rm school ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code) values ($1,$2,$3,'SA') returning id`, [g, `Rm ${n}`, `rm-${n}-${Date.now()}`]);
  const c = await one(`insert into class (school_id, group_id, name) values ($1,$2,'7A') returning id`, [s.id, g]);
  return { groupId: g, schoolId: s.id, classId: c.id };
}
async function personIn(groupId, { accountId, given = "Pat" } = {}) {
  accountId ??= (await one(`insert into account (keycloak_sub, email) values ($1,$2) returning id`, [randomUUID(), `p${++n}-${Date.now()}@example.test`])).id;
  const pe = await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,$3,'Zed') returning id`, [accountId, groupId, given]);
  return { accountId, personId: pe.id };
}

const loginCalls = [];
const deleteLogin = async (sub) => { loginCalls.push(sub); };
const remove = (personId, extra = {}) => tx((db) => removePerson(db, personId, { deleteLogin, ...extra }));

before(async () => { await migrate({ log: () => {} }); });
after(async () => { await pool.end(); });

test("a solo teacher sign-up with nothing else: person, solo group and login all go", async () => {
  const t = await soloTeacher();
  const plan = await tx((db) => planRemoval(db, t.personId));
  assert.equal(plan.can_remove, true);
  assert.equal(plan.group.action, "delete");
  assert.equal(plan.account.action, "delete");
  assert.equal(plan.removes.memberships, 1);
  assert.deepEqual(plan.removes.group_roles, ["owner"]);
  // Previewing changed nothing.
  assert.ok(await exists("person", t.personId));

  const r = await remove(t.personId);
  assert.equal(r.removed, true);
  assert.equal(r._keycloakSub, undefined);
  assert.ok(!(await exists("person", t.personId)));
  assert.ok(!(await exists('"group"', t.group_id)));
  assert.ok(!(await exists("account", t.account_id)));
  assert.equal((await one(`select count(*)::int n from school where group_id = $1`, [t.group_id])).n, 0);
  assert.equal((await one(`select count(*)::int n from app_access where account_id = $1`, [t.account_id])).n, 0);
  assert.ok(loginCalls.includes(t.sub));
});

test("a login with another person keeps the login and the other person", async () => {
  const t = await soloTeacher();
  const s = await school();
  const other = await personIn(s.groupId, { accountId: t.account_id });
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'teacher','active')`, [other.personId, s.schoolId]);
  const before = loginCalls.length;

  const plan = await tx((db) => planRemoval(db, t.personId));
  assert.equal(plan.account.action, "keep");
  assert.equal(plan.account.other_people, 1);
  await remove(t.personId);

  assert.ok(!(await exists("person", t.personId)));
  assert.ok(!(await exists('"group"', t.group_id)));
  assert.ok(await exists("account", t.account_id));
  assert.ok(await exists("person", other.personId));
  assert.equal((await one(`select status from membership where person_id = $1`, [other.personId])).status, "active");
  assert.equal((await one(`select count(*)::int n from app_access where account_id = $1`, [t.account_id])).n, 1);
  assert.equal(loginCalls.length, before, "Keycloak not touched");
});

test("a pupil in a school: class place and guardian link go, school and guardian stay", async () => {
  const s = await school();
  const pupil = await personIn(s.groupId, { given: "Pip" });
  const parent = await personIn(s.groupId, { given: "Pam" });
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'pupil','active')`, [pupil.personId, s.schoolId]);
  await pool.query(`insert into class_member (class_id, person_id, role) values ($1,$2,'pupil')`, [s.classId, pupil.personId]);
  await pool.query(`insert into guardianship (guardian_person_id, pupil_person_id, relationship, status) values ($1,$2,'mother','active')`, [parent.personId, pupil.personId]);
  await pool.query(`insert into activity_event (app_code, idempotency_key, group_id, person_id, event_type, occurred_at)
                    values ('dino', $1, $2, $3, 'login', now())`, [randomUUID(), s.groupId, pupil.personId]);

  const plan = await tx((db) => planRemoval(db, pupil.personId));
  assert.equal(plan.group.action, "keep");
  assert.deepEqual([plan.removes.class_places, plan.removes.guardian_links, plan.removes.activity_events], [1, 1, 1]);
  await remove(pupil.personId);

  assert.ok(!(await exists("person", pupil.personId)));
  assert.ok(!(await exists("account", pupil.accountId)));
  assert.ok(await exists("person", parent.personId));
  assert.ok(await exists("class", s.classId));
  assert.ok(await exists('"group"', s.groupId));
  assert.equal((await one(`select count(*)::int n from guardianship where guardian_person_id = $1`, [parent.personId])).n, 0);
  assert.equal((await one(`select count(*)::int n from activity_event where person_id = $1`, [pupil.personId])).n, 0);
});

test("refuses when the group has billing history, and changes nothing", async () => {
  const t = await soloTeacher();
  await pool.query(`insert into subscription (group_id, plan_code, status, source, scope) values ($1,'materials-shop-teacher-paid','active','paddle','material-shop')`, [t.group_id]);
  const plan = await tx((db) => planRemoval(db, t.personId));
  assert.equal(plan.can_remove, false);
  assert.match(plan.blockers.join(" "), /billing history/);
  await assert.rejects(remove(t.personId), (e) => e.status === 409 && e.code === "cannot_remove");
  assert.ok(await exists("person", t.personId));
  assert.ok(await exists("account", t.account_id));
});

test("refuses the only owner of a group that has other people", async () => {
  const t = await soloTeacher();
  const s = await one(`select id from school where group_id = $1`, [t.group_id]);
  const pupil = await personIn(t.group_id);
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'pupil','active')`, [pupil.personId, s.id]);
  const plan = await tx((db) => planRemoval(db, t.personId));
  assert.equal(plan.group.action, "keep");
  assert.match(plan.blockers.join(" "), /only owner/);
});

test("refuses the caller's own login and a platform admin's", async () => {
  const t = await soloTeacher();
  assert.match((await tx((db) => planRemoval(db, t.personId, { adminAccountId: t.account_id }))).blockers.join(" "), /your own login/);
  await pool.query(`update account set is_platform_admin = true where id = $1`, [t.account_id]);
  assert.match((await tx((db) => planRemoval(db, t.personId))).blockers.join(" "), /platform admin/);
});

test("a Keycloak failure undoes the whole removal", async () => {
  const t = await soloTeacher();
  await assert.rejects(tx((db) => removePerson(db, t.personId, { deleteLogin: async () => { throw new Error("keycloak down"); } })), /keycloak down/);
  assert.ok(await exists("person", t.personId));
  assert.ok(await exists('"group"', t.group_id));
  assert.ok(await exists("account", t.account_id));
});

test("unknown person is a 404", async () => {
  await assert.rejects(tx((db) => planRemoval(db, randomUUID())), (e) => e.status === 404);
});
