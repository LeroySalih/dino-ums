// Applies migrations/*.sql in name order, once each, recorded in schema_migrations with a fingerprint of the file.
//   npm run migrate            apply pending
//   npm run migrate -- --reset drop everything first (testbed only)
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { pool } from "./db.js";
import { why } from "./why.js";

const migrations = new URL("../migrations/", import.meta.url);

/**
 * The login that owns the tables. On a server that is the login of the step ums-migrate, which runs this file before UMS
 * starts; UMS's own login (ums_app) owns none. Tests run with ums_app too, and name the owner here for the tables.
 */
export const owner = process.env.UMS_TEST_OWNER_URL && process.env.NODE_ENV !== "production"
  ? new pg.Pool({ connectionString: process.env.UMS_TEST_OWNER_URL, max: 2, allowExitOnIdle: true }) : pool;
const APP = "ums_app";

const LOCK = 20261230;                 // any fixed number: one start at a time takes it
const WAIT_MINUTES = 4;                // under the 5 minutes scripts/deploy.sh waits for UMS

/** A migration's fingerprint: a file that was applied must stay exactly as it was. */
export const fingerprint = (sql) => createHash("sha256").update(sql).digest("hex");

/**
 * Company design rule 39: applies the missing files, in order, each completely or not at all, and stops before it
 * changes anything if an applied file was edited or a missing one comes late. A database from before fingerprints
 * (December 2026), or a restored backup of one, gets them now, from the files as they are.
 * An applied file that this version doesn't have is left alone: UMS went back to an older version.
 * With a login that may not change tables, as UMS itself has on a server, it only checks that all of this is done.
 */
export async function migrate({ reset = false, log = console.log, dir = migrations, waitMs = WAIT_MINUTES * 60_000 } = {}) {
  if (reset && process.env.NODE_ENV === "production") throw new Error("--reset is refused when NODE_ENV=production");
  const client = await connect(waitMs);
  let locked = false;
  try {
    if (!(await client.query("select has_schema_privilege('public', 'create') as ok")).rows[0].ok) return await check(client, dir, reset);
    locked = (await client.query("select pg_try_advisory_lock($1) as ok", [LOCK])).rows[0].ok;
    if (!locked) {
      log("waiting: another start of UMS is changing the tables");
      await client.query("select set_config('lock_timeout', $1, false)", [`${waitMs}ms`]);
      try { await client.query("select pg_advisory_lock($1)", [LOCK]); locked = true; } catch (e) {
        if (e.code !== "55P03") throw e;
        throw new Error("another start of UMS is still changing the tables, so this one stopped. Nothing was changed by it; start UMS again when the other is done");
      } finally { await client.query("reset lock_timeout"); }
    }
    if (reset) {
      log("reset: dropping schema public");
      await client.query("drop schema public cascade; create schema public;");
    }
    await client.query(`create table if not exists schema_migrations (
      name text primary key, applied_at timestamptz not null default now())`);
    if (!(await client.query("select 1 from pg_attribute where attrelid = 'schema_migrations'::regclass and attname = 'sha256' and not attisdropped")).rowCount) {
      await client.query("alter table schema_migrations add column sha256 text");
    }
    const done = new Map((await client.query("select name, sha256 from schema_migrations")).rows.map((r) => [r.name, r.sha256]));
    const files = await read(dir);

    const newest = files.findLast((f) => done.has(f.name))?.name ?? "";
    for (const f of files) {
      if (done.get(f.name) && done.get(f.name) !== f.sha256) {
        throw new Error(`migration ${f.name} was edited after this database applied it. Nothing was changed. Put the file back as it was, and make the change in a new file with the next number`);
      }
      if (!done.has(f.name) && f.name < newest) {
        throw new Error(`migration ${f.name} comes too late: this database already has ${newest}. Nothing was changed. Give the file the next free number`);
      }
    }
    const unmarked = files.filter((f) => done.has(f.name) && !done.get(f.name));
    if (unmarked.length) {
      await client.query(`update schema_migrations m set sha256 = f.sha256 from unnest($1::text[], $2::text[]) as f(name, sha256)
                           where m.name = f.name and m.sha256 is null`, [unmarked.map((f) => f.name), unmarked.map((f) => f.sha256)]);
      log(`fingerprints kept of ${unmarked.length} files applied before`);
    }

    for (const f of files.filter((x) => !done.has(x.name))) {
      await client.query("begin");
      try {
        await client.query(f.sql);
        await client.query("insert into schema_migrations (name, sha256) values ($1, $2)", [f.name, f.sha256]);
        await client.query("commit");
        log(`applied ${f.name}`);
      } catch (e) {
        await client.query("rollback");
        throw new Error(`migration ${f.name} failed: ${why(e)}`);
      }
    }
    await rowsOnly(client, log);
  } finally {
    if (locked) await client.query("select pg_advisory_unlock($1)", [LOCK]).catch(() => {}); // a lost connection lets go by itself
    client.release();
  }
}

async function read(dir) {
  const files = [];
  for (const name of (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort()) {
    const sql = await readFile(new URL(name, dir), "utf8");
    files.push({ name, sql, sha256: fingerprint(sql) });
  }
  return files;
}

/** Postgres may just be starting, or restarting after its set-up. */
async function connect(waitMs) {
  for (const until = Date.now() + Math.min(waitMs, 60_000); ;) {
    try { return await owner.connect(); } catch (e) {
      if (!["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "57P03"].includes(e.code) || Date.now() >= until) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/** For UMS's own login: stops when the tables aren't those of this version. */
async function check(client, dir, reset) {
  if (reset) throw new Error("--reset needs the login that owns the tables");
  const there = (await client.query("select coalesce(has_schema_privilege('public', 'usage') and (select has_table_privilege(oid, 'select') from pg_class where relname = 'schema_migrations' and relnamespace = 'public'::regnamespace), false) as ok")).rows[0].ok;
  const done = new Map(there ? (await client.query("select name, sha256 from schema_migrations")).rows.map((r) => [r.name, r.sha256]) : []);
  const bad = (await read(dir)).filter((f) => done.get(f.name) !== f.sha256).map((f) => f.name);
  if (bad.length) throw new Error(`the database is not ready for this version of UMS: ${bad.length === 1 ? bad[0] : `${bad[0]} and ${bad.length - 1} more`} not applied as they are here. The step ums-migrate does that before UMS starts: docker compose up -d`);
}

/**
 * Gives UMS's own login, where there is one, exactly this: to read, add, change and delete rows, and to use the
 * counters. Not to change, empty or make a table, nor to write in the list of migrations. After every start, so it
 * also holds for a new table and for a restored backup from before that login.
 */
async function rowsOnly(client, log) {
  if (!(await client.query("select 1 from pg_roles where rolname = $1", [APP])).rowCount) return;
  const todo = (await client.query(`
    with rel as (select oid, oid::regclass as name, relkind, oid = 'schema_migrations'::regclass as list from pg_class
                  where relnamespace = 'public'::regnamespace and relkind in ('r','p','v','m','S')
                    and not exists (select from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = pg_class.oid and d.deptype = 'e')),
         want as (select *, case when relkind = 'S' then array['USAGE','SELECT'] when list then array['SELECT'] else array['SELECT','INSERT','UPDATE','DELETE'] end as rights from rel),
         have as (select w.*, array(select a.privilege_type from pg_class c, aclexplode(c.relacl) a where c.oid = w.oid and a.grantee = $1::regrole) as had from want w)
    select format('revoke all on %1$s %2$s from %3$I; grant %4$s on %1$s %2$s to %3$I', case relkind when 'S' then 'sequence' else 'table' end, name, $1, array_to_string(rights, ', ')) as sql
      from have where not (had @> rights and had <@ rights)
    union all select format('grant usage on schema public to %I', $1) where not has_schema_privilege($1, 'public', 'usage')
    union all select format('grant connect on database %I to %I', current_database(), $1) where not has_database_privilege($1, current_database(), 'connect')`, [APP])).rows;
  if (!todo.length) return;
  await client.query(["begin", ...todo.map((r) => r.sql), "commit"].join(";\n"));
  log(`UMS's own login may use ${todo.length} more tables, counters or the like`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  migrate({ reset: process.argv.includes("--reset") })
    .then(() => pool.end())
    .catch((e) => { console.error(why(e)); process.exit(1); });
}
