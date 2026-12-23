// The first site admin from .env (src/platformadmin.js), against a throwaway *_test database.
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { bootstrapSiteAdmin, runBootstrap, setPlatformAdmin } = await import("../src/platformadmin.js");

const PASSWORD = "a-long-enough-one";

/** Stands in for Keycloak: users by email, and what was asked of it. */
function fakeKeycloak(users = []) {
  const kc = { users: users.map((u) => ({ id: randomUUID(), emailVerified: true, enabled: true, requiredActions: [], ...u })), created: [], down: 0 };
  kc.findUserByEmail = async (email) => { if (kc.down-- > 0) throw new Error(`keycloak GET /users?email=${encodeURIComponent(email)}: 503`); return kc.users.find((u) => u.email === email) ?? null; };
  kc.createUser = async (u) => {
    if (kc.refusal) throw kc.refusal;
    const user = { id: randomUUID(), emailVerified: true, enabled: true, ...u };
    kc.users.push(user); kc.created.push(u);
    return user.id;
  };
  kc.hasOtp = async () => false;
  kc.addRequiredAction = async (id, action) => { const u = kc.users.find((x) => x.id === id); u.requiredActions = [...new Set([...u.requiredActions, action])]; };
  return kc;
}
const run = (kc, extra = {}) => bootstrapSiteAdmin(pool, { email: EMAIL, password: PASSWORD, kc, ...extra });
const admins = async () => (await pool.query(`select email from account where is_platform_admin order by email`)).rows.map((r) => r.email);
const addAccount = async (email, sub = randomUUID(), admin = false) => (await pool.query(
  `insert into account (keycloak_sub, email, is_platform_admin) values ($1,$2,$3) returning *`, [sub, email, admin])).rows[0];

before(async () => { await migrate({ reset: true, log: () => {} }); });
// Each test starts with no site admin and its own address.
let n = 0;
let EMAIL;
beforeEach(async () => {
  await pool.query(`update account set is_platform_admin = false`);
  EMAIL = `first-admin-${++n}@example.test`;
});
after(async () => { await pool.end(); });

test("a new installation: makes the login, once-only password and one-time code due, and audits it", async () => {
  const kc = fakeKeycloak();
  assert.equal(await run(kc, { email: ` ${EMAIL.toUpperCase()} ` }), "created");
  assert.deepEqual(await admins(), [EMAIL]);
  assert.deepEqual(kc.created, [{ username: EMAIL, email: EMAIL, password: { value: PASSWORD, temporary: true }, requiredActions: ["CONFIGURE_TOTP"] }]);
  const row = (await pool.query(`select l.via_app, l.action from audit_log l join account a on a.id::text = l.target_id::text where a.email = $1`, [EMAIL])).rows;
  assert.deepEqual(row, [{ via_app: "bootstrap", action: "admin.platform_admin.grant" }]);

  assert.equal(await run(kc, { password: "another-long-one" }), "ignored"); // the next start
  assert.equal(kc.created.length, 1);
});

test("not set: nothing happens", async () => {
  const kc = fakeKeycloak();
  assert.equal(await run(kc, { email: "" }), "off");
  assert.equal(kc.created.length, 0);
});

test("with a site admin already there, the settings are ignored", async () => {
  await addAccount("someone@example.test", undefined, true);
  const kc = fakeKeycloak();
  assert.equal(await run(kc), "ignored");
  assert.deepEqual(await admins(), ["someone@example.test"]);
  assert.equal(kc.created.length, 0);
});

test("a login that exists already becomes site admin, keeps its password, and must set up a code", async () => {
  const kc = fakeKeycloak([{ email: EMAIL }]);
  assert.equal(await run(kc, { password: "" }), "granted");
  assert.deepEqual(await admins(), [EMAIL]);
  assert.equal(kc.created.length, 0);
  assert.deepEqual(kc.users[0].requiredActions, ["CONFIGURE_TOTP"]);
});

test("refused: weak or missing password, bad address, unchecked or switched-off login", async () => {
  for (const extra of [{ password: "" }, { password: "short" }, { email: "not-an-address" }]) {
    const kc = fakeKeycloak();
    await assert.rejects(run(kc, extra), (e) => e.refused === true);
    assert.equal(kc.created.length, 0);
  }
  await assert.rejects(run(fakeKeycloak([{ email: EMAIL, emailVerified: false }])), /never checked/);
  await assert.rejects(run(fakeKeycloak([{ email: EMAIL, enabled: false }])), /switched off/);
  const kc = fakeKeycloak();
  kc.refusal = Object.assign(new Error("found in a breach"), { code: "password_refused" });
  await assert.rejects(run(kc), (e) => e.refused === true && !e.message.includes(PASSWORD));
  assert.deepEqual(await admins(), []);
});

test("refused: a login that is in a school, or suspended in UMS", async () => {
  const kc = fakeKeycloak([{ email: EMAIL }]);
  const acc = await addAccount(EMAIL, kc.users[0].id);
  const g = (await pool.query(`insert into "group" (kind, name, country_code) values ('school','T','GB') returning id`)).rows[0];
  const s = (await pool.query(`insert into school (group_id, name, short_code, country_code) values ($1,'T','t1','GB') returning id`, [g.id])).rows[0];
  const p = (await pool.query(`insert into person (group_id, account_id, given_name, family_name) values ($1,$2,'A','B') returning id`, [g.id, acc.id])).rows[0];
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'teacher','active')`, [p.id, s.id]);
  await assert.rejects(run(kc), /in a school/);
  await pool.query(`delete from membership where person_id = $1`, [p.id]);
  await pool.query(`update account set status = 'suspended' where id = $1`, [acc.id]);
  await assert.rejects(run(kc), /not active/);
  assert.deepEqual(await admins(), []);
});

test("site admin taken away stays taken away after a restart", async () => {
  const kc = fakeKeycloak();
  await run(kc);
  const account = (await pool.query(`select * from account where email = $1`, [EMAIL])).rows[0];
  await setPlatformAdmin(pool, { account, sub: account.keycloak_sub, on: false, via: "cli", kc });
  await assert.rejects(run(kc), /taken away/);
  assert.deepEqual(await admins(), []);
});

test("at start: waits for Keycloak, never throws, and logs neither address nor password", async () => {
  const lines = [];
  const add = (m) => lines.push(m);
  const log = { log: add, warn: add, error: add };
  const go = (kc, extra) => runBootstrap(pool, { email: EMAIL, password: PASSWORD, kc, ...extra }, { attempts: 3, waitMs: 1, log });
  const down = fakeKeycloak(); down.down = 99;
  assert.equal(await go(down), "failed");
  assert.equal(await go(fakeKeycloak(), { password: "short" }), "refused");
  const slow = fakeKeycloak(); slow.down = 2;
  assert.equal(await go(slow), "created");
  assert.equal(await go(slow), "ignored");
  assert.deepEqual(await admins(), [EMAIL]);
  assert.ok(lines.length >= 5);
  assert.ok(!lines.some((l) => l.includes(EMAIL) || l.includes(encodeURIComponent(EMAIL)) || l.includes(PASSWORD)), lines.join("\n"));
});
