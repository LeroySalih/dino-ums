// After a real restore (GDPR rule 31): everyone who was deleted after the backup
// was made is back in the database, so they are deleted again before UMS reopens.
//
// The list comes from /backups/deleted-people.csv on the server (deploy/backup/
// common.sh): person id, when, why. Ids only. deploy/scripts/delete-again.sh runs
// scripts/delete-again.js with it, while nobody can reach UMS.
import { audit } from "./people.js";
import { planRemoval, removePerson } from "./removal.js";

/** More than this many at once needs a person to say yes: the restore may be there to undo those deletions. */
export const ASK_ABOVE = 30;
// Apps remember the last change they read (GET /v1/apps/changes). The restore put
// the counter back, so new changes would get numbers the apps have passed.
const SKIP = 1_000_000;

/**
 * Waits until Keycloak answers a real question. Just started, it calls itself
 * healthy while it still refuses UMS ("Bootstrap in progress").
 */
export async function waitForKeycloak(ask, { tries = 60, pauseMs = 5000 } = {}) {
  for (let i = 1; ; i++) {
    try { await ask(); return; } catch (e) {
      if (i >= tries) throw e;
      await new Promise((r) => setTimeout(r, pauseMs));
    }
  }
}

/** The list: lines of person_id,when,reason. Lines that are not that are refused, not skipped. */
export function parseDeleted(text) {
  return String(text ?? "").split(/\r?\n/).filter((l) => l.trim()).map((l, i) => {
    const m = /^([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}),([0-9T:.-]+Z),"?([\w -]*)"?$/i.exec(l.trim());
    if (!m || Number.isNaN(Date.parse(m[2]))) throw new Error(`deleted-people.csv, line ${i + 1} can't be read`);
    return { person_id: m[1].toLowerCase(), at: new Date(m[2]), reason: m[3] || "removed" };
  });
}

/** Who on the list is back: in the database, and there since before they were deleted. */
export async function backAgain(db, list) {
  const latest = new Map(list.map((d) => [d.person_id, d]));
  const rows = (await db.query(`select id, created_at from person where id = any($1)`, [[...latest.keys()]])).rows;
  return rows.map((r) => ({ ...latest.get(r.id), created_at: r.created_at })).filter((d) => d.created_at <= d.at);
}

/**
 * Deletes them again, each in its own transaction, their Keycloak login too.
 * Returns { deleted, left: [{ person_id, why }] }. Going round again helps: an
 * only owner, say, can go once the others have.
 */
export async function deleteAgain({ tx, deleteLogin }, people) {
  // One at a time, under a second: setting the counter itself is not for UMS's own login (design rule 39).
  await tx((db) => db.query(`select count(nextval(pg_get_serial_sequence('account_change', 'id'))) from generate_series(0, $1::int)`, [SKIP]));
  let todo = people, deleted = 0;
  for (;;) {
    const left = [];
    for (const d of todo) {
      const why = await tx(async (db) => {
        // Someone deleted with a teacher's classes a moment ago is already gone.
        if (!(await db.query(`select 1 from person where id = $1`, [d.person_id])).rowCount) return null;
        const plan = await planRemoval(db, d.person_id);
        if (!plan.can_remove) return plan.blockers.join(" ");
        await removePerson(db, d.person_id, { deleteLogin, pupilLogins: true, reason: d.reason });
        return null;
      });
      if (why) left.push({ person_id: d.person_id, why }); else deleted++;
    }
    if (!left.length || left.length === todo.length) {
      await tx((db) => audit(db, { action: "restore.deleted_again", capacity: "system", via: "ums", after: { deleted, not_deleted: left.length },
        ...(left.length ? { flag: "high", flagReason: `${left.length} deleted people came back with a backup and could not be deleted again` }
          : { flag: "warn", flagReason: "a backup was restored" }) }));
      return { deleted, left };
    }
    const again = new Set(left.map((l) => l.person_id));
    todo = todo.filter((d) => again.has(d.person_id));
  }
}
