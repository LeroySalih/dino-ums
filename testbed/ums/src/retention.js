// Deleting a school's data when its read-only time is over (Leroy, Dec 5 2026;
// docs/design/10-school-agreements.md).
//
// When a school group's data agreement ends, its data is read-only for
// UMS_READ_ONLY_MONTHS (12). After that the group is deleted with everyone
// and everything in it, as scripts/cleanup-unverified.js does for leftover
// solo spaces. Logins go only when the account has no person left in another
// group; a platform admin's login is always kept. The audit log is kept (ids
// and counts only), with one 'retention.delete' row per group.
//
// The sweep runs in the server every UMS_RETENTION_SWEEP_HOURS (6) and can be
// previewed or run by hand with scripts/retention.js. A new agreement before
// the date stops it (the group is active again).
import { config } from "./config.js";
import { agreementState } from "./agreements.js";
import { deleteGroupsAndAccounts } from "./cleanup.js";
import { purgeOldRecords } from "./records.js";
import { audit } from "./people.js";
import { why } from "./why.js";

/** Groups past their read-only time, with what would go. Reads only. */
export async function planRetention(db, now = new Date()) {
  const candidates = (await db.query(
    `select distinct g.id, g.kind, g.name from "group" g join school_agreement sa on sa.group_id = g.id
      where g.status <> 'deleted' and not exists (select 1 from school_agreement l where l.group_id = g.id and l.ended_at is null)`)).rows;
  const due = [];
  for (const g of candidates) {
    const st = await agreementState(db, g.id, now);
    if (st.state !== "expired") continue;
    const counts = (await db.query(
      `select (select count(*) from person where group_id = $1)::int as people,
              (select count(*) from school where group_id = $1)::int as schools,
              (select count(*) from class where group_id = $1)::int as classes,
              (select count(*) from activity_event where group_id = $1)::int as activity_events`, [g.id])).rows[0];
    const accounts = (await db.query(
      `select a.id, a.is_platform_admin,
              (select count(*) from person p2 where p2.account_id = a.id and p2.group_id <> $1)::int as other_people
         from account a where a.id in (select account_id from person where group_id = $1)`, [g.id])).rows;
    due.push({ group_id: g.id, kind: g.kind, ended_at: st.agreement.ended_at, read_only_until: st.read_only_until, ...counts,
      logins_deleted: accounts.filter((a) => !a.other_people && !a.is_platform_admin).map((a) => a.id),
      logins_kept: accounts.filter((a) => a.other_people || a.is_platform_admin).length });
  }
  return due;
}

/**
 * Deletes every group in the plan, one transaction per group (pass `tx`).
 * Returns what went, and the Keycloak ids to delete afterwards (pass
 * deleteLogin to do that here).
 */
export async function runRetention({ tx, now = new Date(), deleteLogin = null, log = () => {} }) {
  const plan = await tx((db) => planRetention(db, now));
  const done = [];
  for (const g of plan) {
    const subs = await tx(async (db) => {
      // Re-check under a lock: a new agreement may have arrived.
      await db.query(`select id from "group" where id = $1 for update`, [g.group_id]);
      if ((await agreementState(db, g.group_id, now)).state !== "expired") return null;
      await db.query(`select set_config('ums.removal_reason', 'school_data_deleted', true)`);
      const s = await deleteGroupsAndAccounts(db, [g.group_id], g.logins_deleted);
      await audit(db, { capacity: "system", via: "retention", groupId: g.group_id, action: "retention.delete", targetType: "group", targetId: g.group_id,
        after: { ended_at: g.ended_at, read_only_until: g.read_only_until, people: g.people, schools: g.schools, classes: g.classes,
          activity_events: g.activity_events, logins_deleted: g.logins_deleted.length, logins_kept: g.logins_kept } });
      return s;
    });
    if (!subs) continue;
    log(`deleted group ${g.group_id} (${g.people} people, ${g.classes} classes)`);
    let failed = 0;
    if (deleteLogin) for (const sub of subs) await deleteLogin(sub).catch(() => { failed++; });
    done.push({ ...g, keycloak_subs: subs, keycloak_failed: failed });
  }
  // Agreement records whose 6 years after the end are over (rule 25, src/records.js).
  const records = await tx((db) => purgeOldRecords(db));
  if (Object.values(records).some(Boolean)) log(`deleted old agreement records ${JSON.stringify(records)}`);
  return done;
}

/** Runs the sweep now and then every UMS_RETENTION_SWEEP_HOURS. */
export function startRetentionSweep({ tx, deleteLogin }) {
  if (!config.retention.autoDelete) return console.log("[retention] automatic deletion is off (UMS_RETENTION_AUTO_DELETE=false)");
  const run = () => runRetention({ tx, deleteLogin, log: (m) => console.log(`[retention] ${m}`) })
    .catch((e) => console.error("[retention] sweep failed:", why(e)));
  setTimeout(run, 30_000).unref();
  setInterval(run, config.retention.sweepHours * 3600_000).unref();
}
