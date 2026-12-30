// Canary records and keys (GDPR design rule 17, Leroy, Dec 20 2026).
//
// Made-up things planted where a thief would look, that nothing legitimate
// ever uses. If one is used, UMS refuses it and raises an alert:
//
//   a bait key    a key in the api_key table that looks like a live API key.
//                 Nothing in UMS reads that table. Its hash is on the
//                 revoked_key list; presenting it as a Bearer token to any
//                 UMS API trips the alert. Extra bait keys (e.g. in a decoy
//                 file on the server, scripts/plant-canaries.js --decoy) go
//                 on the same list.
//   a bait login  a made-up account with no Keycloak user. Its keycloak_sub
//                 is on the blocked_login list; a token for it can only exist
//                 if someone made that Keycloak user or forged a token, so any
//                 sign-in as it trips the alert.
//
// The lists have plain names (revoked keys, blocked logins) so that a copy of
// the database doesn't say which rows are bait.
//
// An alert: an audit_log row (action canary.tripped, outcome refused), an
// "[ALERT] canary" line in the log, and an email to UMS_ALERT_EMAIL when UMS
// can send email (at most one per canary per hour), with a push through ntfy
// beside it. With no email set, the alert sender (src/alerts.js) sends it to
// ntfy and the webhook. Ids and labels only, in every one (rule 26): the
// address it came from is in the audit_log row, shown at Site admin >
// Installation (uses(), below), and in the log line, for when the row can't be written.
import { createHash, randomBytes } from "node:crypto";
import { pool } from "./db.js";
import { config } from "./config.js";
import { audit } from "./people.js";
import * as mailer from "./mailer.js";
import { ntfyStatus, postNtfy } from "./alerts.js";
import { why } from "./why.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
export const hashKey = (key) => createHash("sha256").update(String(key)).digest("hex");

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** A key that looks like a live secret API key. */
export function baitKey() {
  return `ums_sk_live_${[...randomBytes(32)].map((b) => BASE62[b % 62]).join("")}`;
}

// The lists, kept in memory so a request costs one hash, not a query.
let keys = new Set(), logins = new Set(), loadedAt = 0;
const RELOAD_MS = 60_000;

export async function reload(db = pool) {
  keys = new Set((await db.query(`select key_hash from revoked_key`)).rows.map((r) => r.key_hash));
  logins = new Set((await db.query(`select keycloak_sub from blocked_login`)).rows.map((r) => String(r.keycloak_sub)));
  loadedAt = Date.now();
}
async function fresh() {
  if (Date.now() - loadedAt > RELOAD_MS) await reload().catch((e) => console.error("[canary] reload:", why(e)));
}

const lastMail = new Map();

/** Records a trip and raises the alert. Never throws. */
export async function trip({ kind, label, where, ip = null }, db = pool, { ntfy = postNtfy, ntfyOn = ntfyStatus().on } = {}) {
  try {
    console.error(`[ALERT] canary ${kind} "${label}" used (${where})${ip ? ` from ${ip}` : ""}`);
    const to = config.alertEmail;
    // Flagged high in the audit log (src/alerts.js); marked as already alerted
    // when this sends its own email, so the alert sender doesn't send it again.
    await audit(db, { action: "canary.tripped", outcome: "refused", via: "ums", targetType: kind, after: { label, where, ip },
      alerted: Boolean(to && mailer.mailConfigured()) });
    const k = `${kind}:${label}`;
    if (to && mailer.mailConfigured() && Date.now() - (lastMail.get(k) ?? 0) > 3600_000) {
      lastMail.set(k, Date.now());
      // No address, and not what was asked for, in the push or the email: ids and event types only (rule 26).
      if (ntfyOn) await ntfy({ title: `UMS alert: a canary ${kind} was used`, priority: 5, tags: ["rotating_light"], click: `${config.publicUrl}/admin/audit?flag=high`,
        message: `From ${new URL(config.publicUrl).host}\ncanary.tripped (refused): ${label}\nThe database or a server file may have been copied. See the breach plan.` })
        .catch((e) => console.error("[canary] ntfy:", why(e)));
      await mailer.send({ to, subject: `UMS alert: a canary ${kind} was used`,
        text: `A canary ${kind} ("${label}") was just used on ${config.publicUrl}.\n\n`
          + `Nothing legitimate uses it, so the database or a server file may have been copied. UMS refused it.\n`
          + `When it was used, what was asked for and the address it came from: ${config.publicUrl}/admin/installation#canaries\n`
          + `Then follow the breach plan.` });
    }
  } catch (e) {
    console.error("[canary] alert failed:", why(e));
  }
}

/**
 * Express middleware for the APIs: a Bearer token (or x-api-key) on the
 * revoked list trips the alert and is refused before anything else looks at it.
 */
export async function checkKeys(req, _res, next) {
  try {
    const h = req.headers.authorization ?? "";
    const presented = [h.startsWith("Bearer ") ? h.slice(7) : "", req.headers["x-api-key"] ?? ""].filter(Boolean);
    if (!presented.length) return next();
    await fresh();
    for (const k of presented) {
      const hash = hashKey(k);
      if (!keys.has(hash)) continue;
      const row = (await pool.query(
        `update revoked_key set seen_count = seen_count + 1, last_seen_at = now() where key_hash = $1 returning label`, [hash])).rows[0];
      await trip({ kind: "key", label: row?.label ?? "revoked key", where: `${req.method} ${req.path}`, ip: req.ip });
      return next(fail(401, "bad_token", "This key has been revoked"));
    }
    next();
  } catch (e) {
    next(e);
  }
}

/** Call with the Keycloak sub of every sign-in, before using it. Throws (403) on a blocked login. */
export async function checkLogin(sub, where, ip = null) {
  await fresh();
  if (!sub || !logins.has(String(sub))) return;
  const row = (await pool.query(
    `update blocked_login set seen_count = seen_count + 1, last_seen_at = now() where keycloak_sub = $1 returning label`, [sub])).rows[0];
  await trip({ kind: "login", label: row?.label ?? "blocked login", where, ip });
  throw fail(403, "account_not_active", "This account can't be used");
}

/**
 * Plants the canaries if they are not there yet: one bait key and one bait
 * login. Safe to run again. `email` is the bait login's address (best on a
 * domain you own, so mail to it is a sign too); a made-up one otherwise.
 */
export async function plant(db, { email = null } = {}) {
  const made = [];
  if (!(await db.query(`select 1 from api_key limit 1`)).rowCount) {
    const key = baitKey();
    await db.query(`insert into api_key (name, key) values ('Reporting export (legacy)', $1)`, [key]);
    await db.query(`insert into revoked_key (key_hash, label) values ($1, 'api_key: Reporting export (legacy)') on conflict do nothing`, [hashKey(key)]);
    made.push("bait key in api_key");
  }
  if (!(await db.query(`select 1 from blocked_login limit 1`)).rowCount) {
    const sub = (await db.query(`select gen_random_uuid() as id`)).rows[0].id;
    const addr = email ?? `ops-${randomBytes(3).toString("hex")}@example.org`;
    const acc = (await db.query(
      `insert into account (keycloak_sub, email, display_name, country_code) values ($1,$2,'Data Ops',null) returning id`, [sub, addr])).rows[0];
    await db.query(`insert into blocked_login (keycloak_sub, label) values ($1, $2)`, [sub, `account ${acc.id}`]);
    made.push("bait login");
  }
  await reload(db);
  return made;
}

/** Adds an extra bait key (for a decoy file elsewhere). Returns the key: shown once. */
export async function addKey(db, label) {
  const key = baitKey();
  await db.query(`insert into revoked_key (key_hash, label) values ($1,$2)`, [hashKey(key), String(label).slice(0, 80)]);
  await reload(db);
  return key;
}

/** For site admin only: the latest uses, with the address each came from. */
export async function uses(db, max = 20) {
  return (await db.query(
    `select occurred_at, target_type as kind, after->>'label' as label, after->>'where' as "where", after->>'ip' as ip
       from audit_log where action = 'canary.tripped' order by id desc limit $1`, [max])).rows;
}

/** For site admin: what is planted and whether it was ever used. Labels only. */
export async function list(db) {
  return (await db.query(
    `select 'key' as kind, label, created_at, last_seen_at, seen_count from revoked_key
     union all select 'login', label, created_at, last_seen_at, seen_count from blocked_login
     order by created_at`)).rows;
}
