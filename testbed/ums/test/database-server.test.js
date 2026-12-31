// UMS and its database server: a Postgres restart doesn't stop UMS, and a server that is running out of
// room is an alert (src/db.js, src/serverlimits.js).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, query, tx } = await import("../src/db.js");
const { admin } = await import("./logins.js");
const { migrate } = await import("../src/migrate.js");
const { ROOM, diskPercent, flagRoom, overLimit } = await import("../src/serverlimits.js");

const other = await admin.connect();
before(async () => { await migrate({ log: () => {} });});
after(async () => { other.release(); await pool.end(); });

const cut = (pid) => other.query(`select pg_terminate_backend($1)`, [pid]);

test("a waiting connection that Postgres closes doesn't stop UMS, and the next question is answered", async (t) => {
  const said = t.mock.method(console, "error", () => {});
  assert.ok(pool.listenerCount("error"), "nobody listens, so UMS would stop");
  const pid = (await query(`select pg_backend_pid() as pid`)).rows[0].pid;
  await cut(pid);
  for (let i = 0; i < 100 && !said.mock.callCount(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.match(said.mock.calls[0].arguments[0], /^\[db\]/);
  assert.equal((await query(`select 1 as n`)).rows[0].n, 1);
});

test("a connection lost inside a transaction: the caller gets the error, and it isn't used again", async (t) => {
  t.mock.method(console, "error", () => {});
  let pid;
  await assert.rejects(tx(async (db) => {
    pid = (await db.query(`select pg_backend_pid() as pid`)).rows[0].pid;
    await cut(pid);
    await db.query(`select pg_sleep(1)`);
  }), /terminat|closed|not queryable/i);
  assert.notEqual((await query(`select pg_backend_pid() as pid`)).rows[0].pid, pid);
});

test("a full disk is one alert a day; under the limit there is none", async () => {
  const db = await pool.connect(); // undone at the end: rows in the audit log can't be deleted
  try {
    await db.query("begin");
    const at = (n, more) => flagRoom(db, { disk: async () => n, ...more });
    assert.deepEqual(await at(ROOM.diskPercent - 1), []);
    assert.deepEqual(await at(ROOM.diskPercent), ["disk"]);
    assert.deepEqual(await at(95), [], "told once");
    const row = (await db.query(`select flag, flag_reason, after from audit_log where action = 'system.room'`)).rows;
    assert.deepEqual(row, [{ flag: "high", flag_reason: "the server's disk is 80% full", after: { what: "disk", percent: 80 } }]);
    assert.deepEqual(await at(95, { againHours: 0 }), ["disk"], "told again once that time has passed");
  } finally {
    await db.query("rollback");
    db.release();
  }
});

test("the disk is counted as df does; a missing folder is not checked", async () => {
  assert.equal(await diskPercent("/", async () => ({ blocks: 100, bfree: 25, bavail: 20 })), 79);
  const real = await diskPercent("/");
  assert.ok(real >= 0 && real <= 100);
  assert.deepEqual(await overLimit(pool, { disk: () => diskPercent("/no/such/folder") }), []);
});

test("nearly no connections left, or a very big database, is found", async () => {
  const fake = { query: async (sql) => ({ rows: sql.includes("max_connections") ? [{ used: 80, most: 100 }] : [{ name: "maths_ranger", bytes: 6 * 1024 ** 3 }] }) };
  assert.deepEqual((await overLimit(fake, { disk: async () => 1 })).map((x) => x.reason),
    ["80 of Postgres's 100 connections are in use", "the database maths_ranger is 6.0 GB"]);
});

test("a login that may not measure other databases still gets an answer", async () => {
  await admin.query(`drop role if exists room_test_plain`);
  await admin.query(`create role room_test_plain`);
  await admin.query(`grant room_test_plain to ums_app`);
  try {
    await tx(async (db) => { await db.query(`set local role room_test_plain`); assert.deepEqual(await overLimit(db, { disk: async () => 1 }), []); });
  } finally { await admin.query(`drop role room_test_plain`); }
});
