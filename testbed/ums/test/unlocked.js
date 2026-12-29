// The audit log can't be changed (migration 056). A test that has to pretend rows
// are older, or gone, does it here: in one transaction, with the lock back on after.
export async function changeAuditLog(pool, sql, params) {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("alter table audit_log disable trigger audit_log_locked");
    await c.query(sql, params);
    await c.query("alter table audit_log enable trigger audit_log_locked");
    await c.query("commit");
  } catch (e) { await c.query("rollback"); throw e; } finally { c.release(); }
}
