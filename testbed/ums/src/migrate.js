// Applies migrations/*.sql in name order, once each, recorded in schema_migrations.
//   npm run migrate            apply pending
//   npm run migrate -- --reset drop everything first (testbed only)
import { readdir, readFile } from "node:fs/promises";
import { pool } from "./db.js";
import { why } from "./why.js";

const dir = new URL("../migrations/", import.meta.url);

export async function migrate({ reset = false, log = console.log } = {}) {
  const client = await pool.connect();
  try {
    if (reset && process.env.NODE_ENV === "production") throw new Error("--reset is refused when NODE_ENV=production");
    if (reset) {
      log("reset: dropping schema public");
      await client.query("drop schema public cascade; create schema public;");
    }
    await client.query(`create table if not exists schema_migrations (
      name text primary key, applied_at timestamptz not null default now())`);
    const done = new Set((await client.query("select name from schema_migrations")).rows.map((r) => r.name));
    const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
    for (const f of files) {
      if (done.has(f)) continue;
      const sql = await readFile(new URL(f, dir), "utf8");
      await client.query("begin");
      try {
        await client.query(sql);
        await client.query("insert into schema_migrations (name) values ($1)", [f]);
        await client.query("commit");
        log(`applied ${f}`);
      } catch (e) {
        await client.query("rollback");
        throw new Error(`migration ${f} failed: ${why(e)}`);
      }
    }
  } finally {
    client.release();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  migrate({ reset: process.argv.includes("--reset") })
    .then(() => pool.end())
    .catch((e) => { console.error(why(e)); process.exit(1); });
}
