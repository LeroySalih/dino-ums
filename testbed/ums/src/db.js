import pg from "pg";
import { config } from "./config.js";

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });

export const query = (text, params) => pool.query(text, params);

/** Runs fn(client) inside a transaction. */
export async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const result = await fn(client);
    await client.query("commit");
    return result;
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
}

let superuser;
/**
 * Runs fn(client) inside a transaction as one person: row level security
 * (migration 040) then lets the database return and change only that person,
 * their linked children and people at schools where they are active staff,
 * whatever the school's rules or the query say.
 */
export async function asViewer(personId, fn) {
  if (!personId) throw new Error("asViewer needs a person");
  return tx(async (db) => {
    superuser ??= (await db.query(`select rolsuper or rolbypassrls as yes from pg_roles where rolname = current_user`)).rows[0].yes;
    if (superuser) await db.query(`set local role ums_viewer`);
    await db.query(`select set_config('ums.viewer', $1, true)`, [personId]);
    return fn(db);
  });
}
