// The migration script (company design rule 39): only missing files, in order, each completely or not at all; an edited or late file stops UMS before anything changes.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");
const { fingerprint, migrate } = await import("../src/migrate.js");
const { pool } = await import("../src/db.js");

const real = new URL("../migrations/", import.meta.url);
const made = [];
/** A folder of migration files: the made-up ones given, by name. */
async function folder(files) {
  const path = await mkdtemp(join(tmpdir(), "ums-migrations-"));
  made.push(path);
  for (const [name, sql] of Object.entries(files)) await writeFile(join(path, name), sql);
  return pathToFileURL(`${path}/`);
}
const A = "create table a (i int);", B = "create table b (i int);", C = "create table c (i int);";
const run = async (files, o = {}) => { const said = []; await migrate({ dir: files instanceof URL ? files : await folder(files), log: (m) => said.push(m), ...o }); return said; };
const rows = async () => (await pool.query("select name, sha256 from schema_migrations order by name")).rows;
const there = async (t) => (await pool.query("select to_regclass($1) is not null as yes", [t])).rows[0].yes;

beforeEach(async () => {
  // New connections: 040 makes a function that lasts as long as its connection, so it can't run twice on one.
  for (const c of await Promise.all(Array.from({ length: pool.totalCount }, () => pool.connect()))) c.release(true);
  await pool.query("drop schema public cascade; create schema public");
});
after(async () => { for (const p of made) await rm(p, { recursive: true, force: true }); await pool.end(); });

test("each file is applied once, in order, with its fingerprint", async () => {
  assert.deepEqual(await run({ "002_b.sql": B, "001_a.sql": A }), ["applied 001_a.sql", "applied 002_b.sql"]);
  assert.deepEqual(await rows(), [{ name: "001_a.sql", sha256: fingerprint(A) }, { name: "002_b.sql", sha256: fingerprint(B) }]);
  assert.deepEqual(await run({ "001_a.sql": A, "002_b.sql": B }), []);
});

test("an edited file stops it, by name, before a new file is applied", async () => {
  await run({ "001_a.sql": A });
  await assert.rejects(run({ "001_a.sql": `${A} `, "002_b.sql": B }), /001_a\.sql was edited after .* Nothing was changed\. Put the file back/);
  assert.equal(await there("b"), false);
  await run({ "001_a.sql": A, "002_b.sql": B });   // put back: it carries on
  assert.equal(await there("b"), true);
});

test("a late file stops it, by name", async () => {
  await run({ "001_a.sql": A, "003_c.sql": C });
  await assert.rejects(run({ "001_a.sql": A, "002_b.sql": B, "003_c.sql": C, "004_d.sql": "create table d (i int);" }), /002_b\.sql comes too late: .* already has 003_c\.sql\. Nothing was changed\. Give the file the next/);
  assert.equal(await there("b") || await there("d"), false);
});

test("a file that fails half way leaves nothing behind", async () => {
  await assert.rejects(run({ "001_a.sql": A, "002_b.sql": `${B} select 1/0;` }), /002_b\.sql failed: database error 22012/);
  assert.deepEqual((await rows()).map((r) => r.name), ["001_a.sql"]);
  assert.equal(await there("b"), false);
});

/** A database as an older UMS left it: the real files up to `last`, and its record without fingerprints. */
async function older(last) {
  const path = await folder({});
  await cp(real, path, { recursive: true, filter: (p) => !p.endsWith(".sql") || p.split("/").pop() <= last });
  await run(path);
  await pool.query("alter table schema_migrations drop column sha256");
}
for (const [what, last] of [["version 1.0, live today", "059_app_sign_in_flows.sql"], ["the 1.1 preview", "064_parent_items.sql"], ["an old backup", "030_zzz"]]) {
  test(`a database of ${what} carries on and gets its fingerprints`, async () => {
    await older(last);
    const before = (await rows().catch(() => pool.query("select name from schema_migrations").then((r) => r.rows))).length;
    const said = await run(real);
    assert.equal(said[0], `fingerprints kept of ${before} files applied before`);
    for (const f of await readdir(real)) {
      if (f.endsWith(".sql")) assert.equal((await rows()).find((r) => r.name === f)?.sha256, fingerprint(await readFile(new URL(f, real), "utf8")), f);
    }
    assert.deepEqual(await run(real), []);
  });
}

test("065: apps that were off when someone was deleted are told now, once, with today's date", async () => {
  await older("064_parent_items.sql");
  const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
  await pool.query("insert into app (code, name, keycloak_client_id) values ('app-on','On','app-on'),('app-off','Off','app-off'),('app-never','Never','app-never')");
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school','S','GB') returning id`)).id;
  const s = (await one("insert into school (group_id, name, short_code, country_code, verification) values ($1,'S','s-065','GB','verified') returning id", [g])).id;
  await pool.query("insert into school_app (school_id, app_code, enabled) values ($1,'app-on',true),($1,'app-off',false)", [s]);
  const person = async () => {
    const a = (await one("insert into account (keycloak_sub, username) values (gen_random_uuid(), gen_random_uuid()::text) returning id")).id;
    return (await one("insert into person (account_id, group_id) values ($1,$2) returning id", [a, g])).id;
  };
  const [gone, stays] = [await person(), await person()];
  await pool.query("delete from person where id = $1", [gone]);
  await pool.query("update account_change set occurred_at = now() - interval '30 days'");
  // Someone whose own school is gone too, and someone put back by a restore: nothing is added for them.
  await pool.query("insert into account_change (person_id, group_id, change, reason, apps) values (gen_random_uuid(), gen_random_uuid(), 'removed', 'removed', '{app-on}'), ($1, $2, 'removed', 'removed', '{app-on}')", [stays, g]);
  const last = (await one("select max(id) as id from account_change")).id;
  await run(real);
  const { rows } = await pool.query("select person_id, change, reason, apps, occurred_at > now() - interval '1 minute' as today from account_change where id > $1", [last]);
  assert.deepEqual(rows, [{ person_id: gone, change: "removed", reason: "removed", apps: ["app-off"], today: true }]);
  assert.deepEqual((await one("select apps from account_change where person_id = $1 order by id limit 1", [gone])).apps, ["app-on"], "the first row stays as it was");
});

test("a file that was edited before fingerprints were kept doesn't stop it (023, 024 and 031 changed on their branches)", async () => {
  await run({ "001_a.sql": "create table a (i int, on_the_branch int);" });
  await pool.query("alter table schema_migrations drop column sha256");
  assert.deepEqual(await run({ "001_a.sql": A, "002_b.sql": B }), ["fingerprints kept of 1 files applied before", "applied 002_b.sql"]);
});

test("going back to an older version and forward again works", async () => {
  await run({ "001_a.sql": A, "002_b.sql": B });
  assert.deepEqual(await run({ "001_a.sql": A }), []);                 // the older version has no 002
  await pool.query("insert into schema_migrations (name) values ('003_c.sql')"); // version 1.0 keeps no fingerprint
  await pool.query(C);
  assert.deepEqual(await run({ "001_a.sql": A, "002_b.sql": B, "003_c.sql": C }), ["fingerprints kept of 1 files applied before"]);
});

test("two starts at once: one waits for the other, and both finish", async () => {
  const dir = await folder({ "001_a.sql": `${A} select pg_sleep(0.5);`, "002_b.sql": B });
  const said = await Promise.all([run(dir), run(dir)]);
  assert.deepEqual(said.map((s) => s.join()).sort(), ["applied 001_a.sql,applied 002_b.sql", "waiting: another start of UMS is changing the tables"]);
});

test("a start doesn't wait for ever, and leaves its connection as it was", async () => {
  const other = await pool.connect();
  try {
    await other.query("select pg_advisory_lock(20261230)");
    await assert.rejects(run({ "001_a.sql": A }, { waitMs: 100 }), /another start of UMS is still changing the tables/);
  } finally { await other.query("select pg_advisory_unlock_all()"); other.release(); }
  assert.equal((await pool.query("show lock_timeout")).rows[0].lock_timeout, "0");
  assert.deepEqual(await run({ "001_a.sql": A }), ["applied 001_a.sql"]);
});

// Caught here, not first on a server, where UMS would not start.
test("migrations/fingerprints.txt lists every file as it is", async () => {
  const files = (await readdir(real)).filter((f) => f.endsWith(".sql")).sort();
  const now = await Promise.all(files.map(async (f) => `${fingerprint(await readFile(new URL(f, real), "utf8"))}  ${f}`));
  const listed = (await readFile(new URL("fingerprints.txt", real), "utf8")).trim().split("\n");
  assert.deepEqual(listed, now, "A new migration: add its line at the end (sha256sum <file>). Never change a line that is there: a server or the preview has applied that file, so put the file back and write a new one with the next number.");
  assert.equal(new Set(files.map((f) => f.slice(0, 3))).size, files.length, "two migrations have the same number");
});

test("every migration also runs as on live: an ordinary login, with what the Postgres set-up gives it and no more", async () => {
  const setup = await readFile(new URL("../../../deploy/postgres/init.sh", import.meta.url), "utf8");
  const older = await readFile(new URL("../../../deploy/backup/entrypoint.sh", import.meta.url), "utf8");
  const grants = setup.split("\n").filter((l) => /^grant .* to ums;$/.test(l));
  assert.ok(grants.length);
  for (const g of grants) assert.ok(older.includes(`-c "${g.slice(0, -1)}"`), "a server set up earlier gets it too");
  const name = `ums_ordinary_${process.pid}_test`, url = new URL(process.env.UMS_DATABASE_URL);
  await pool.query(`create role ${name} login password 'x'`);
  try {
    await pool.query(`create database ${name} owner ${name}`);
    for (const g of grants) await pool.query(g.replace(/ to ums;$/, ` to ${name}`));
    Object.assign(url, { username: name, password: "x", pathname: `/${name}` });
    const r = spawnSync(process.execPath, [fileURLToPath(new URL("../src/migrate.js", import.meta.url))], { env: { ...process.env, UMS_DATABASE_URL: url.href }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  } finally {
    await pool.query(`drop database if exists ${name} with (force)`);
    for (const g of grants) await pool.query(g.replace(/^grant /, "revoke ").replace(/ to ums;$/, ` from ${name}`));
    await pool.query(`drop role ${name}`);
  }
});
