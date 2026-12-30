// Copies Keycloak's saved events into the audit log ("Breach detection process", UMS-6; company
// design rules 13 and 15; docs/design/20-exports-and-alerts.md). Keycloak deletes them after 30
// days; the audit log keeps them 6 years. What is copied: the kind of event, ids, the app, the
// time, the IP address and Keycloak's error code. Never the username typed: people type names and
// email addresses there.
//
// Events of "master", Keycloak's own admin realm, are copied too, as keycloak.console_*: who signs
// in to the admin console, and changes to its admins. All but signing out are high alerts (UMS-1,
// ADMIN_CHANGE; UMS-6 wants the administrator told of sign-in errors and credential changes).
//
// Runs every minute, from the newest event already copied. A copy that keeps failing for 24 hours
// is a high alert, because events not copied within 30 days are lost. A server that kept its events
// for ever starts deleting them only after the first full copy (eventsCopied).
import { createHmac, randomBytes } from "node:crypto";
import { LIMITS } from "./alerts.js";
import * as keycloak from "./keycloak.js";
import { audit } from "./people.js";
import { why } from "./why.js";

const EVERY_MS = 60_000;
const OVERLAP_MS = 10 * 60_000; // events are looked at again for this long, in case one was saved late
const PAGE = 200;
const short = (v) => (v == null ? undefined : String(v).slice(0, 200));
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const LOCKED = /^USER_DISABLED_BY_(TEMPORARY|PERMANENT)_LOCKOUT/;

// Wrong details, or an account already locked. Other errors (an old link, a cancelled sign-in) aren't tries.
const WRONG = new Set(["invalid_user_credentials", "user_not_found", "user_disabled", "user_temporarily_disabled"]);
// Tells unknown usernames apart without keeping them. A new key at each start, never stored.
const key = randomBytes(32);

/**
 * Notes a failed sign-in and returns a high flag when its address has 20 or
 * more across 5 or more usernames in 10 minutes (rule 15), at most once an hour
 * for each address.
 */
async function sprayFlag(db, e) {
  const typed = e.details?.username?.trim().toLowerCase();
  const who = e.userId ?? (typed ? createHmac("sha256", key).update(typed).digest("hex") : null);
  if (e.type !== "LOGIN_ERROR" || !WRONG.has(e.error) || !e.ipAddress || !who) return null;
  const at = new Date(e.time);
  const { id } = (await db.query(`insert into failed_sign_in (occurred_at, ip, who) values ($1,$2,$3) returning id`, [at, e.ipAddress, who])).rows[0];
  const n = (await db.query(
    `select count(*) filter (where occurred_at > $2::timestamptz - interval '10 minutes')::int as tries,
            count(distinct who) filter (where occurred_at > $2::timestamptz - interval '10 minutes')::int as names, bool_or(flagged) as told
       from failed_sign_in where ip = $1 and occurred_at > $2::timestamptz - interval '1 hour' and occurred_at <= $2::timestamptz`, [e.ipAddress, at])).rows[0];
  if (n.told || n.tries < LIMITS.failedSignIns || n.names < LIMITS.failedUsernames) return null;
  await db.query(`update failed_sign_in set flagged = true where id = $1`, [id]);
  return { flag: "high", flagReason: `${n.tries} failed sign-ins across ${n.names} usernames from one address in 10 minutes` };
}

/** The UMS account of a Keycloak user, and whether it is staff or a site admin; null if there is none. */
async function accountOf(db, sub) {
  if (!UUID.test(sub ?? "")) return null;
  return (await db.query(
    `select a.id, a.is_platform_admin or exists (select 1 from person p join membership m on m.person_id = p.id
              where p.account_id = a.id and m.status = 'active' and m.role <> 'pupil') as staff
       from account a where a.keycloak_sub = $1`, [sub])).rows[0] ?? null;
}

async function userEntry(db, e) {
  const acc = await accountOf(db, e.userId);
  const failed = Boolean(e.error) || e.type.endsWith("_ERROR"), locked = LOCKED.test(e.type);
  return {
    action: `keycloak.${e.type.toLowerCase()}`, outcome: failed || locked ? "refused" : "ok",
    // Someone who got the password wrong hasn't shown who they are, so the account is only the target.
    actorAccount: failed || locked ? null : acc?.id, targetType: acc ? "account" : null, targetId: acc?.id,
    ip: e.ipAddress, after: { client: short(e.clientId), error: short(e.error), keycloak_user: acc ? undefined : short(e.userId) },
    ...(locked ? { flag: acc?.staff ? "high" : "warn", flagReason: `${acc?.staff ? "a staff or admin" : "an"} account was locked after wrong sign-ins` } : await sprayFlag(db, e)),
  };
}

async function adminEntry(db, e, self) {
  const by = e.authDetails ?? {};
  const acc = await accountOf(db, by.userId);
  const own = by.userId === self; // UMS's own changes are in the audit log already, by the person who made them
  return {
    action: "keycloak.admin_change", outcome: e.error ? "error" : "ok", actorAccount: acc?.id, ip: by.ipAddress,
    after: { operation: short(e.operationType), resource: short(e.resourceType), path: short(e.resourcePath), error: short(e.error),
      by: own ? "ums" : acc ? undefined : short(by.userId) },
    ...(own ? {} : { flag: "high", flagReason: "Keycloak's settings or accounts were changed outside UMS" }),
  };
}

/** The console's admins have no UMS account, so these hold their Keycloak id. */
async function consoleUserEntry(db, e) {
  const entry = await userEntry(db, e);
  const what = LOCKED.test(e.type) ? "a Keycloak console admin was locked after wrong sign-ins"
    : entry.outcome === "refused" ? "a sign-in to Keycloak's admin console was refused"
      : e.type === "LOGIN" ? "someone signed in to Keycloak's admin console"
        : e.type === "LOGOUT" ? null : "a Keycloak console admin's password or sign-in method was changed";
  // Tries here count towards "many failed sign-ins from one address" too, so say so when this one reaches it.
  const spray = entry.flag === "high" && !LOCKED.test(e.type) ? `; ${entry.flagReason}` : "";
  return { ...entry, action: `keycloak.console_${e.type.toLowerCase()}`, flag: what ? "high" : undefined, flagReason: what ? what + spray : undefined };
}

async function consoleAdminEntry(db, e, self) {
  return { ...await adminEntry(db, e, self), action: "keycloak.console_admin_change", flag: "high",
    flagReason: "Keycloak's own admins or settings were changed" };
}

const KINDS = { user: userEntry, admin: adminEntry, console_user: consoleUserEntry, console_admin: consoleAdminEntry };

/** Copies every event not copied yet. Returns how many of each kind. */
export async function copyEvents({ tx, kc = keycloak }) {
  const copied = { user: 0, admin: 0, console_user: 0, console_admin: 0 };
  const self = await kc.serviceUserId();
  for (const [kind, entry] of Object.entries(KINDS)) {
    const start = await tx(async (db) => (await db.query(`select copied_to from keycloak_event_copy where kind = $1`, [kind])).rows[0].copied_to);
    let from = Math.max(0, new Date(start).getTime() - OVERLAP_MS), first = 0;
    for (;;) {
      const page = await kc.savedEvents(kind, { from, first, max: PAGE });
      copied[kind] += await tx(async (db) => {
        await db.query(`select 1 from keycloak_event_copy where kind = $1 for update`, [kind]);
        const ids = page.map((e) => `keycloak:${e.id}`);
        const have = new Set((await db.query(`select source_id from audit_log where source_id = any($1)`, [ids])).rows.map((r) => r.source_id));
        let n = 0;
        for (const e of page) {
          const sourceId = `keycloak:${e.id}`;
          if (have.has(sourceId)) continue;
          have.add(sourceId);
          await audit(db, { capacity: "system", via: "keycloak", ...await entry(db, e, self),
            occurredAt: new Date(e.time), sourceId });
          n++;
        }
        const newest = page.length ? new Date(page.at(-1).time) : null;
        await db.query(`update keycloak_event_copy set copied_to = greatest(copied_to, $2::timestamptz), last_ok_at = now() where kind = $1`, [kind, newest]);
        return n;
      });
      if (page.length < PAGE) break;
      // Go on from the last event's time, not by counting: Keycloak may be deleting old ones meanwhile.
      const last = page.at(-1).time;
      if (last > from) { from = last; first = 0; } else first += PAGE;
    }
  }
  return copied;
}

/** After 24 hours without a working copy, writes a high flag, once a day. */
export async function flagStuckCopy({ tx }) {
  return tx(async (db) => {
    const stuck = (await db.query(
      `select min(last_ok_at) as since from keycloak_event_copy having min(last_ok_at) < now() - interval '24 hours'
          and not exists (select 1 from audit_log where action = 'keycloak.copy_failed' and occurred_at > now() - interval '24 hours')`)).rows[0];
    if (!stuck) return false;
    await audit(db, { capacity: "system", via: "ums", action: "keycloak.copy_failed", outcome: "error", after: { since: stuck.since },
      flag: "high", flagReason: "sign-in events have not been copied from Keycloak for 24 hours; it deletes them after 30 days" });
    return true;
  });
}

/** One run: copy everything, then tell Keycloak so. Every time: its realm may have been set up or restored since. */
export async function copyRun({ tx, kc = keycloak }) {
  await copyEvents({ tx, kc });
  await kc.eventsCopied();
}

export function startEventCopy({ tx }) {
  let told = "";
  const run = async () => {
    try { await copyRun({ tx }); told = ""; } catch (e) {
      if (told !== why(e)) console.error("[keycloak-events] copy failed:", why(e));
      told = why(e);
      await flagStuckCopy({ tx }).catch((x) => console.error("[keycloak-events]", why(x)));
    }
    setTimeout(run, EVERY_MS).unref();
  };
  setTimeout(run, 20_000).unref();
}
