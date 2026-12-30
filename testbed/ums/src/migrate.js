// Applies migrations/*.sql in name order, once each, recorded in schema_migrations with a fingerprint of the file.
//   npm run migrate            apply pending
//   npm run migrate -- --reset drop everything first (testbed only)
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { pool } from "./db.js";
import { why } from "./why.js";

const migrations = new URL("../migrations/", import.meta.url);

const LOCK = 20261230;                 // any fixed number: one start at a time takes it
const WAIT_MINUTES = 4;                // under the 5 minutes scripts/deploy.sh waits for UMS

/** A migration's fingerprint: a file that was applied must stay exactly as it was. */
export const fingerprint = (sql) => createHash("sha256").update(sql).digest("hex");

/**
 * Company design rule 39: applies the missing files, in order, each completely or not at all, and stops before it
 * changes anything if an applied file was edited or a missing one comes late. A database from before fingerprints
 * (December 2026), or a restored backup of one, gets them now, from the files as they are.
 * An applied file that this version doesn't have is left alone: UMS went back to an older version.
 */
export async function migrate({ reset = false, log = console.log, dir = migrations, waitMs = WAIT_MINUTES * 60_000 } = {}) {
  if (reset && process.env.NODE_ENV === "production") throw new Error("--reset is refused when NODE_ENV=production");
  const client = await pool.connect();
  let locked = false;
  try {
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
    const files = [];
    for (const name of (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort()) {
      const sql = await readFile(new URL(name, dir), "utf8");
      files.push({ name, sql, sha256: fingerprint(sql) });
    }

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
  } finally {
    if (locked) await client.query("select pg_advisory_unlock($1)", [LOCK]).catch(() => {}); // a lost connection lets go by itself
    client.release();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  migrate({ reset: process.argv.includes("--reset") })
    .then(() => pool.end())
    .catch((e) => { console.error(why(e)); process.exit(1); });
}
