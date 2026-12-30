// Room on the database server. Apps' databases live on UMS's Postgres, so a full disk, no
// connections left or one app's database growing without end would stop sign-in for every app. Checked every
// hour; a warning sign (high) goes to the alert channels (src/alerts.js), at most once a day for each one.
// Only names and sizes of databases: nothing that is in them.
import { statfs } from "node:fs/promises";
import { why } from "./why.js";

const GB = 1024 ** 3;
export const ROOM = Object.freeze({
  diskPercent: 80,         // of the server's disk
  connectionPercent: 80,   // of the connections Postgres allows
  databaseBytes: 5 * GB,   // one database
  againHours: 24,
});

/** How full the disk is that holds this folder, in percent, as df counts it. A Docker volume is on the server's own disk. */
export async function diskPercent(path = "/app/data", read = statfs) {
  const s = await read(path), used = s.blocks - s.bfree;
  return Math.ceil(100 * used / (used + s.bavail));
}

/** What is over a limit now: [{ what, reason, ... }]. */
export async function overLimit(db, { disk = diskPercent } = {}) {
  const found = [];
  const pct = await disk().catch(() => null); // no such folder (a developer's machine): not checked
  if (pct !== null && pct >= ROOM.diskPercent) found.push({ what: "disk", percent: pct, reason: `the server's disk is ${pct}% full` });
  const c = (await db.query(`select (select count(*) from pg_stat_activity where backend_type = 'client backend')::int as used, current_setting('max_connections')::int as most`)).rows[0];
  if (100 * c.used >= ROOM.connectionPercent * c.most) found.push({ what: "connections", used: c.used, reason: `${c.used} of Postgres's ${c.most} connections are in use` });
  // Only databases this login may measure: its own, or all of them with pg_read_all_stats or as a superuser.
  const big = (await db.query(
    `select datname as name, pg_database_size(oid)::float8 as bytes from pg_database
      where not datistemplate and case when has_database_privilege(oid, 'connect') or pg_has_role('pg_read_all_stats', 'usage') then pg_database_size(oid) >= $1 else false end
      order by datname`, [ROOM.databaseBytes])).rows;
  for (const d of big) found.push({ what: `database ${d.name}`, bytes: d.bytes, reason: `the database ${d.name} is ${(d.bytes / GB).toFixed(1)} GB` });
  return found;
}

/** Writes a high flag for each limit passed, unless one was written for it in the last day. Returns what was flagged. */
export async function flagRoom(db, { againHours = ROOM.againHours, ...options } = {}) {
  const flagged = [];
  for (const { what, reason, ...rest } of await overLimit(db, options)) {
    const r = await db.query(
      `insert into audit_log (capacity, via_app, action, outcome, after, flag, flag_reason)
       select 'system', 'ums', 'system.room', 'error', $1::jsonb, 'high', $2
        where not exists (select from audit_log where action = 'system.room' and after->>'what' = $3 and occurred_at > now() - make_interval(hours => $4))`,
      [JSON.stringify({ what, ...rest }), reason, what, againHours]);
    if (r.rowCount) flagged.push(what);
  }
  return flagged;
}

/** Checks a minute after the start, then every hour. */
export function startRoomCheck(pool) {
  const go = () => flagRoom(pool).catch((e) => console.error("[room]", why(e)));
  setTimeout(go, 60_000).unref();
  setInterval(go, 3600_000).unref();
}
