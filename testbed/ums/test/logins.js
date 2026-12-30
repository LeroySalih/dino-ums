// For a test that must do what UMS's own login may not (test/setup.mjs): `owner` owns the tables, `admin` is Postgres's own.
import pg from "pg";
const as = (url) => new pg.Pool({ connectionString: url ?? process.env.UMS_DATABASE_URL, max: 4, allowExitOnIdle: true });
export const owner = as(process.env.UMS_TEST_OWNER_URL);
export const admin = as(process.env.UMS_TEST_ADMIN_URL);
for (const p of [owner, admin]) p.on("error", () => {});
// As deploy/preview/connect-apps.sh runs it: with the login that owns the tables.
export async function byOwner(fn) {
  const c = await owner.connect();
  try { await c.query("begin"); const out = await fn(c); await c.query("commit"); return out; } catch (e) { await c.query("rollback"); throw e; } finally { c.release(); }
}
