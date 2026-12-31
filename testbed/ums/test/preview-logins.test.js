// The preview's own logins (src/previewlogins.js), against a throwaway *_test database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { byOwner } = await import("./logins.js");
const { migrate } = await import("../src/migrate.js");
const { setPreviewLogins, setPreviewTestSchool, TEST_SCHOOL, MORE_SCHOOLS, A02, T02, SITE_ADMIN, SCHOOL_ADMIN } = await import("../src/previewlogins.js");
const { findApp, safeReturnTo } = await import("../src/signup.js");

// Stands in for Keycloak: an account row with a made-up subject.
async function ensureAccount(db, { email, firstName, lastName }) {
  const found = (await db.query(`select * from account where email = $1`, [email])).rows[0];
  if (found) return { account: found, created: false };
  const account = (await db.query(`insert into account (keycloak_sub, email, display_name) values ($1,$2,$3) returning *`,
    [randomUUID(), email, `${firstName} ${lastName}`])).rows[0];
  return { account, created: true };
}
const run = () => tx((db) => setPreviewLogins(db, { password: "x", ensureAccount }));
const admins = async () => (await pool.query(`select email from account where is_platform_admin order by email`)).rows.map((r) => r.email);

before(async () => { await migrate({ reset: true, log: () => {} }); });
after(async () => { await pool.end(); });

test("the site admin is leroy@mr-salih-test.org and nobody else, also on a preview that had another", async () => {
  assert.equal(SITE_ADMIN, "leroy@mr-salih-test.org");
  // An existing preview: the earlier site admin and the made-up DINO Leroy.
  for (const email of ["test@mr-salih.org", "leroy@westfield.test"])
    await pool.query(`insert into account (keycloak_sub, email, is_platform_admin) values ($1,$2,true)`, [randomUUID(), email]);

  await run();
  assert.deepEqual(await admins(), [SITE_ADMIN]);

  const { schoolId } = await run(); // again: no duplicates
  assert.deepEqual(await admins(), [SITE_ADMIN]);
  assert.equal((await pool.query(`select count(*)::int n from school where short_code = 'bisak'`)).rows[0].n, 1);
  const m = await pool.query(
    `select m.role from membership m join person p on p.id = m.person_id join account a on a.id = p.account_id
      where a.email = $1 and m.school_id = $2 and m.status = 'active'`, [SCHOOL_ADMIN, schoolId]);
  assert.deepEqual(m.rows.map((r) => r.role), ["school_admin"]);
});

test("the BISAK school admin is leroy@bisak-test.org, and the earlier leroysalih@bisak-test.org leaves BISAK", async () => {
  assert.equal(SCHOOL_ADMIN, "leroy@bisak-test.org");
  const { schoolId } = await run();
  const school = (await pool.query(`select group_id from school where id = $1`, [schoolId])).rows[0];
  const old = (await ensureAccount(pool, { email: "leroysalih@bisak-test.org", firstName: "Leroy", lastName: "Salih" })).account;
  const p = (await pool.query(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Leroy','Salih') returning id`, [old.id, school.group_id])).rows[0];
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'school_admin','active')`, [p.id, schoolId]);

  await run();
  const active = await pool.query(
    `select a.email from membership m join person p on p.id = m.person_id join account a on a.id = p.account_id
      where m.school_id = $1 and m.status = 'active' and m.role = 'school_admin' order by a.email`, [schoolId]);
  assert.deepEqual(active.rows.map((r) => r.email), [SCHOOL_ADMIN]);
});

test("DINO-lite takes home accounts on the preview, and the sign-up wizard can go back to it", async () => {
  await run();
  const app = await findApp(pool, "dino");
  assert.equal(safeReturnTo(app, `${process.env.UMS_PUBLIC_URL ?? "http://localhost:4000"}/dino/`), `${process.env.UMS_PUBLIC_URL ?? "http://localhost:4000"}/dino/`);
  assert.equal((await pool.query(`select self_signup and approved as ok from app where code = 'dino'`)).rows[0].ok, true);
});

test("DINO-lite (dino) asks for the sensitive group on the preview, and nothing is approved for it", async () => {
  await run();
  await run(); // again: the same request, no duplicates
  const asked = (await pool.query(`select group_key, actions from app_scope where app_code = 'dino' order by group_key`)).rows;
  assert.deepEqual(asked.map((r) => `${r.group_key}:${r.actions.join("+")}`), ["additional:create+read+update+delete", "basic:create+read", "sensitive:create+read+update+delete", "sign_in:read+update"]);
  const approved = (await pool.query(`select count(*)::int n from school_app_scope where app_code = 'dino' and group_key = 'sensitive'`)).rows[0].n;
  assert.equal(approved, 0, "each school admin approves it themselves");
});

test("BISAK (Test) has its own school admin, also on a preview that had only the teacher and the pupil", async () => {
  const { schoolAccess } = await import("../src/schools.js");
  const { capsFor } = await import("../src/caps.js");
  const { findPupils, createParentCode } = await import("../src/parents.js");
  const admin = TEST_SCHOOL.people.find((p) => p.role === "school_admin"), pupil = TEST_SCHOOL.people.find((p) => p.role === "pupil");
  const go = () => tx((db) => setPreviewTestSchool(db, { password: "x", ensureAccount }));
  const { schoolId } = await go();
  const who = async () => (await pool.query(`select p.id, m.role from person p join account a on a.id = p.account_id join membership m on m.person_id = p.id
    where a.email = $1 and m.school_id = $2 and m.status = 'active'`, [admin.email, schoolId])).rows;
  assert.deepEqual(await who(), [{ id: admin.id, role: "school_admin" }]);

  // As the preview was before, with someone made by hand at Site admin with the same email.
  await pool.query(`delete from membership where person_id = $1`, [admin.id]);
  await pool.query(`delete from person where id = $1`, [admin.id]);
  await go();
  await go();
  assert.equal((await who()).length, 1, "back, once");
  const byHand = randomUUID();
  await pool.query(`delete from membership where person_id = $1`, [admin.id]);
  await pool.query(`update person set id = $2 where id = $1`, [admin.id, byHand]);
  await go();
  assert.deepEqual(await who(), [{ id: byHand, role: "school_admin" }]);

  // The school's pages open for them, and a parent code can be made for the pupil.
  const ctx = { aud: "ums", sub: byHand, acct: (await pool.query(`select id from account where email = $1`, [admin.email])).rows[0].id, grp: TEST_SCHOOL.group, caps: await capsFor(pool, byHand) };
  assert.equal((await schoolAccess(pool, ctx, schoolId)).role, "admin");
  assert.deepEqual((await findPupils(pool, schoolId, "p01")).map((p) => p.id), [pupil.id]);
  await pool.query(`insert into school_agreement (group_id, version, is_interim, method, signer_name, signer_role) values ($1,'testbed',true,'recorded','Testbed','Testbed')`, [TEST_SCHOOL.group]);
  assert.match((await tx((db) => createParentCode(db, { ctx, pupilPersonId: pupil.id }))).code, /^[A-Z2-9]{4}-/);
});

test("a second school in BISAK (Test)'s group and a teacher in two groups, added to a preview in use without touching what is there", async () => {
  const { contextFor } = await import("../src/context.js");
  const { capsFor } = await import("../src/caps.js");
  const { setSchoolApp } = await import("../src/agreements.js");
  const { connectUms, readPreviewApp } = await import("../src/previewapps.js");
  const { north, oakfield } = MORE_SCHOOLS;
  const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
  const go = () => tx((db) => setPreviewTestSchool(db, { password: "x", ensureAccount }));
  // As the preview was before: only the first school, with an address typed for the pupil.
  const { schoolId } = await go();
  const pupil = TEST_SCHOOL.people[1].id, teacher = TEST_SCHOOL.people[0].id;
  for (const id of [north.id, oakfield.id]) {
    for (const sql of [`delete from class_member where class_id in (select id from class where school_id = $1)`, `delete from class where school_id = $1`, `delete from membership where school_id = $1`,
      `delete from school_sign_in_method where school_id = $1`, `delete from school where id = $1`]) await pool.query(sql, [id]);
  }
  await pool.query(`insert into parent_contact (pupil_person_id, box, relation, school_id, email_sealed, email_fingerprint) values ($1,'mother','mother',$2,'v1:x','k:x')`, [pupil, schoolId]);
  const before = await one(`select to_jsonb(c) as c from parent_contact c`);
  assert.equal((await go()).schoolId, schoolId);
  assert.equal((await go()).schoolId, schoolId, "the first school is still the one");
  assert.deepEqual(await one(`select to_jsonb(c) as c from parent_contact c`), before, "typed addresses stay");
  assert.deepEqual((await pool.query(`select person_id, role from class_member where class_id = $1 order by role`, [TEST_SCHOOL.classId])).rows,
    [{ person_id: pupil, role: "pupil" }, { person_id: teacher, role: "teacher" }], "26-6H has the same people");

  const app = readPreviewApp(JSON.stringify({ client: "maths-ranger", name: "Maths Ranger", origin: "https://maths-ranger-preview.example.org", callback: "/auth/callback", secret: "s".repeat(43) }));
  await byOwner((db) => connectUms(db, [app]));
  for (const g of [TEST_SCHOOL.group, oakfield.group])
    await pool.query(`insert into school_agreement (group_id, version, is_interim, method, signer_name, signer_role) values ($1,'testbed',true,'recorded','Testbed','Testbed')`, [g]);
  const { _setInstallation, readInstallation } = await import("../src/installation.js");
  _setInstallation({ ...readInstallation(), school: true });
  const places = async (id) => (await capsFor(pool, id, { app: "maths-ranger" })).map((c) => c.school).sort();
  for (const id of [teacher, pupil]) assert.deepEqual(await places(id), [schoolId, north.id].sort());

  // a02 runs only the second school, and an app switched off there stays off after the next push.
  const a02 = await one(`select p.id, array_agg(m.school_id || ' ' || m.role) as at from person p join account a on a.id = p.account_id join membership m on m.person_id = p.id where a.email = $1 group by p.id`, [A02.email]);
  assert.deepEqual(a02, { id: A02.id, at: [`${north.id} school_admin`] });
  await tx((db) => setSchoolApp(db, { schoolId: north.id, appCode: "maths-ranger", enabled: false, actor: { via: "test" } }));
  await go();
  await byOwner((db) => connectUms(db, [app]));
  for (const id of [teacher, pupil]) assert.deepEqual(await places(id), [schoolId]);

  // t02 has to choose a group, and both have the same ids after a reset.
  const account = await one(`select * from account where email = $1`, [T02.email]);
  await assert.rejects(contextFor(pool, { account, appCode: "maths-ranger" }), { code: "group_required" });
  for (const [groupId, id] of Object.entries(T02.ids)) assert.equal((await contextFor(pool, { account, appCode: "maths-ranger", groupId })).person.id, id);
});

test("the preview's logins are refused on production", () => {
  const r = spawnSync(process.execPath, ["scripts/preview-logins.js"], { cwd: new URL("..", import.meta.url), encoding: "utf8", env: { ...process.env, NODE_ENV: "production" } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /will not run when NODE_ENV=production/);
});
