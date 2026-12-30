// Row level security on parent links and single-use codes (migration 063): the
// database's own limit, whatever a query asks for. Against a throwaway *_test database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { asViewer, pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { capsFor } = await import("../src/caps.js");
const pa = await import("../src/parents.js");
const { currentVersions } = await import("../src/legal.js");
const { setSchoolSettings, settingsForPerson } = await import("../src/schoolsettings.js");

let n = 0;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
before(() => migrate({ log: () => {} }));
after(() => pool.end());

/** A trust with schools A and B. Each has an admin, a teacher and a pupil linked to a parent of their own. */
async function trust() {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('organisation',$1,'GB') returning id`, [`Rls ${++n}`])).id;
  await pool.query(`insert into school_agreement (group_id, version, method, signer_name, signer_role) values ($1,'t','recorded','X','Principal')`, [g]);
  const add = async (school, role) => {
    const acc = await one(`insert into account (keycloak_sub, email, display_name) values ($1,$2,'Pat Quinn') returning *`, [randomUUID(), `rls${++n}-${Date.now()}@example.test`]);
    const id = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Pat','Quinn') returning id`, [acc.id, g])).id;
    if (role) await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,$3,'active')`, [id, school, role]);
    return { id, acc };
  };
  const mk = async () => {
    const s = (await one(`insert into school (group_id, name, short_code, country_code, verification) values ($1,$2,$3,'GB','verified') returning id`, [g, `Rls School ${++n}`, `rls-${n}-${Date.now()}`])).id;
    const x = { s, admin: await add(s, "school_admin"), teacher: await add(s, "teacher"), pupil: await add(s, "pupil"), parent: await add() };
    x.link = (await one(`insert into guardianship (guardian_person_id, pupil_person_id, relationship, status) values ($1,$2,'mother','active') returning id`, [x.parent.id, x.pupil.id])).id;
    return x;
  };
  const ctx = async (who) => ({ sub: who.id, acct: who.acc.id, grp: g, aud: "dino", caps: await capsFor(pool, who.id) });
  return { g, add, ctx, a: await mk(), b: await mk() };
}
const links = (who) => asViewer(who.id, async (db) => (await db.query(`select id from guardianship`)).rows.map((r) => r.id));
const codes = (who) => asViewer(who.id, async (db) => (await db.query(`select id from parent_link_code`)).rows.map((r) => r.id));
const makeCode = async (t, who, pupil) => { const ctx = await t.ctx(who); return asViewer(who.id, (db) => pa.createParentCode(db, { ctx, pupilPersonId: pupil.id })); };

test("a link is read only by the parent and the pupil in it, whatever the query asks for", async () => {
  const { a, b } = await trust();
  assert.deepEqual(await links(a.parent), [a.link]);
  assert.deepEqual(await links(a.pupil), [a.link]);
  assert.deepEqual(await links(b.parent), [b.link]);
  assert.deepEqual(await links(a.admin), []);
  assert.deepEqual(await links(a.teacher), []);
  assert.ok((await pool.query(`select id from guardianship where id = any($1)`, [[a.link, b.link]])).rowCount === 2, "UMS's own jobs still see every link");
});

test("nobody running as a person can make, change or remove a link", async () => {
  const { a, b } = await trust();
  const insert = (who, pupil) => asViewer(who.id, (db) => db.query(
    `insert into guardianship (guardian_person_id, pupil_person_id, relationship, status) values ($1,$2,'other','active')`, [who.id, pupil.id]));
  await assert.rejects(insert(a.parent, b.pupil), /row-level security/);
  await assert.rejects(insert(a.admin, a.pupil), /row-level security/);
  for (const sql of [`update guardianship set status = 'active', pupil_person_id = '${b.pupil.id}'`, `delete from guardianship`]) {
    assert.equal((await asViewer(a.parent.id, (db) => db.query(sql))).rowCount, 0);
  }
  assert.equal((await one(`select pupil_person_id from guardianship where id = $1`, [a.link])).pupil_person_id, a.pupil.id);
});

test("the token's children: a parent's own, kept beside a staff role, and gone with the link or parent access", async () => {
  const t = await trust(), { a, b } = t;
  const guardian = async (who) => (await capsFor(pool, who.id)).find((c) => c.r === "guardian")?.pupils;
  assert.deepEqual(await guardian(a.parent), [a.pupil.id]);
  // A teacher at A with a child at B reaches everyone at A, but only their own child as a parent.
  await pool.query(`insert into guardianship (guardian_person_id, pupil_person_id, relationship, status) values ($1,$2,'father','active')`, [a.teacher.id, b.pupil.id]);
  assert.deepEqual((await capsFor(pool, a.teacher.id)).map((c) => c.r), ["teacher", "guardian"]);
  assert.deepEqual(await guardian(a.teacher), [b.pupil.id]);
  await tx((db) => setSchoolSettings(db, { schoolId: b.s, values: { parent_access: false }, actor: {} }));
  assert.equal(await guardian(a.teacher), undefined);
  await pool.query(`update guardianship set status = 'revoked' where id = $1`, [a.link]);
  assert.equal(await guardian(a.parent), undefined);
});

test("school settings read as the parent: their children's schools only", async () => {
  const { g, a, b } = await trust();
  const schools = (who) => asViewer(who.id, async (db) => (await settingsForPerson(db, { personId: who.id, groupId: g })).map((s) => s.school_id));
  assert.deepEqual(await schools(a.parent), [a.s]);
  assert.deepEqual(await schools(b.parent), [b.s]);
  assert.deepEqual(await schools(a.admin), [a.s]);
});

test("codes: a school's staff make, see and cancel their own school's only; parents and pupils see none", async () => {
  const t = await trust(), { a, b } = t;
  const made = await makeCode(t, a.admin, a.pupil);
  assert.deepEqual(await codes(a.admin), [made.code_id]);
  for (const who of [b.admin, b.teacher, a.parent, a.pupil]) assert.deepEqual(await codes(who), []);
  await assert.rejects(makeCode(t, b.admin, a.pupil), { code: "not_found" });
  // Even with the checks in the code wrong: B's admin passes A's school id.
  await assert.rejects(asViewer(b.admin.id, (db) => pa.cancelParentCode(db, { schoolId: a.s, codeId: made.code_id, actor: {} })), { code: "not_found" });
  await assert.rejects(asViewer(a.parent.id, (db) => db.query(
    `insert into parent_link_code (group_id, school_id, pupil_person_id, code_hash, expires_at) values ($1,$2,$3,'x', now() + interval '1 day')`, [t.g, b.s, b.pupil.id])), /row-level security/);
  assert.equal((await asViewer(a.admin.id, (db) => pa.cancelParentCode(db, { schoolId: a.s, codeId: made.code_id, actor: {} }))).cancelled, true);
});

test("the group's owner can still cancel a code; staff who left can't see any", async () => {
  const t = await trust(), { a } = t, owner = await t.add();
  await pool.query(`insert into group_role (person_id, role) values ($1,'owner')`, [owner.id]);
  const made = await makeCode(t, a.admin, a.pupil);
  assert.equal((await asViewer(owner.id, (db) => pa.cancelParentCode(db, { schoolId: a.s, codeId: made.code_id, actor: {} }))).cancelled, true);
  await pool.query(`update membership set status = 'left' where person_id = $1`, [a.admin.id]);
  assert.deepEqual(await codes(a.admin), []);
});

test("a parent who isn't linked yet can still use a code, and is then in the list", async () => {
  const t = await trust(), { a } = t, second = await t.add();
  const made = await makeCode(t, a.admin, a.pupil);
  await tx((db) => pa.redeemParentCode(db, { account: second.acc, code: made.code, relationship: "father", responsibility: true, versions: currentVersions() }));
  assert.equal((await links(second)).length, 1, "their own link, not the other parent's");
  assert.deepEqual((await capsFor(pool, second.id)).find((c) => c.r === "guardian").pupils, [a.pupil.id]);
});

test("reading as the parent works for a child who left the school (not shown) and a home child (shown)", async () => {
  const { a } = await trust();
  const names = (who) => asViewer(who, async (db) => (await db.query(`select p.id from person p join guardianship g on g.pupil_person_id = p.id where child_visible(p.id)`)).rows.map((r) => r.id));
  await pool.query(`update membership set status = 'left' where person_id = $1`, [a.pupil.id]);
  assert.deepEqual(await names(a.parent.id), []);
  assert.deepEqual(await capsFor(pool, a.parent.id), []);
  const g = (await one(`insert into "group" (kind, name, country_code) values ('home',$1,'GB') returning id`, [`Rls home ${++n}`])).id;
  const mk = async () => {
    const acc = await one(`insert into account (keycloak_sub, email, display_name) values ($1,$2,'Pat Quinn') returning id`, [randomUUID(), `rls${++n}-${Date.now()}@example.test`]);
    return (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Pat','Quinn') returning id`, [acc.id, g])).id;
  };
  const parent = await mk(), child = await mk();
  await pool.query(`insert into group_role (person_id, role) values ($1,'owner')`, [parent]);
  await pool.query(`insert into guardianship (guardian_person_id, pupil_person_id, relationship, status, confirmed_via) values ($1,$2,'mother','active','home_account')`, [parent, child]);
  assert.deepEqual(await names(parent), [child]);
  assert.deepEqual((await capsFor(pool, parent)).find((c) => c.r === "guardian").pupils, [child]);
});

test("it is forced, so it holds for the live database user, who owns the tables", async () => {
  const rows = (await pool.query(`select relname from pg_class where relname in ('guardianship','parent_link_code') and relkind = 'r' and relrowsecurity and relforcerowsecurity order by 1`)).rows;
  assert.deepEqual(rows.map((r) => r.relname), ["guardianship", "parent_link_code"]);
});
