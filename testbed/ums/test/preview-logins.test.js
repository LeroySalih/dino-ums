// The preview's own logins (src/previewlogins.js), against a throwaway *_test database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { setPreviewLogins, SITE_ADMIN, SCHOOL_ADMIN } = await import("../src/previewlogins.js");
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
