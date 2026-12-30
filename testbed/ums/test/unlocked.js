// The audit log can't be changed (migration 057). A test that has to pretend rows
// are older, or gone, does it here: in one transaction, with the lock back on after.
import { owner } from "./logins.js";

export async function changeAuditLog(sql, params) {
  const c = await owner.connect(); // UMS's own login can't take the lock off
  try {
    await c.query("begin");
    await c.query("alter table audit_log disable trigger audit_log_locked");
    await c.query(sql, params);
    await c.query("alter table audit_log enable trigger audit_log_locked");
    await c.query("commit");
  } catch (e) { await c.query("rollback"); throw e; } finally { c.release(); }
}
