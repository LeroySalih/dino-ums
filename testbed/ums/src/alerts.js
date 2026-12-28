// Warning signs in the audit log, alerts and the heartbeat (GDPR day 4,
// company design rule 15; Leroy, Dec 20 2026; docs/design/20-exports-and-alerts.md).
//
// Every audit row goes through flagFor() as it is written (src/people.js
// audit()). A row can be flagged:
//   warn  shown in site admin (Audit log, "Warning signs only"), no alert
//   high  also sent at once to every channel set up: ntfy (UMS_NTFY_*, the
//         company's own server, design rule 26), UMS_ALERT_EMAIL and
//         UMS_ALERT_WEBHOOK
// The reason is short text with no names, emails or logins: alerts carry ids
// only, like the rest of the audit log.
//
// What is flagged:
//   - bulk exports (warn), and high when unusual: a fourth in 24 hours by one
//     account or a sixth in the school group, or by an account under 7 days old
//   - reads of people across several schools by one account in an hour
//   - refused site admin sign-ins, and UMS sign-ins from a new address
//   - mass changes (25+ people or rows in one action; 200+ is high), one person
//     changing the details of 25 or more pupils in an hour (200 is high) or
//     clearing them for more than 30 in 10 minutes (high), data
//     deletion sweeps, pupil data rules switched off, and any canary.* row
//     (bait records and keys, GDPR day 2)
//   - who can sign up being changed for the whole installation (warn)
//   - the audit log having been silent for 24 hours (the heartbeat, below)
// A new school signing up is no warning sign and gets no flag, but is sent on
// the same channels, because it waits for Leroy to verify it (Dec 22 2026).
//
// The heartbeat: the server writes a system.heartbeat row every hour, so a
// gap means UMS was down or could not write its log. GET /health shows the
// newest row's time for the dashboard app to watch; UMS itself raises a high
// flag when it finds a gap of 24 hours or more.
import { config } from "./config.js";
import { send } from "./mailer.js";

export const BULK_EXPORTS = ["export.request", "export.school_request", "export.download"];
export const LIMITS = Object.freeze({
  accountExportsPerDay: 3,   // a 4th bulk export by one account in 24 hours is high
  groupExportsPerDay: 5,     // a 6th in one school group in 24 hours is high
  newAccountDays: 7,         // bulk exports by accounts younger than this are high
  crossSchoolGroups: 3,      // people reads in this many school groups in an hour
  massWarn: 25, massHigh: 200,
  clearedIn10Minutes: 30,    // pupil details cleared for more pupils than this by one person is high
  silentHours: 24,
});
const PEOPLE_READS = ["admin.read.people", "admin.read.person", "admin.read.people_by_login", "admin.read.class_members"];
const COUNT_KEYS = ["added", "removed", "people", "deleted", "imported", "count", "accounts", "classes", "persons", "removed_values"];

const count = async (db, sql, params) => (await db.query(sql, params)).rows[0].n;

/** The biggest people/rows count an audit row's `after` reports (nested one level), or 0. */
export function changeSize(after) {
  if (!after || typeof after !== "object") return 0;
  let n = 0;
  for (const [k, v] of Object.entries(after)) {
    if (COUNT_KEYS.includes(k) && Number.isFinite(Number(v)) && typeof v !== "boolean") n = Math.max(n, Number(v));
    else if (v && typeof v === "object" && !Array.isArray(v)) n = Math.max(n, changeSize(v));
  }
  return n;
}

/**
 * Pupils' details are saved one pupil at a time, so a mass change shows only in
 * how many pupils one person changed lately. Flagged as the count reaches a
 * limit, not on every row after it.
 */
async function pupilFieldFlag(db, e) {
  if (!e.actorAccount) return null;
  // How many other pupils they changed in that time, and whether this one is already counted.
  const lately = async (minutes, clearedOnly) => (await db.query(
    `select count(distinct target_id) filter (where target_id <> $2)::int as others, coalesce(bool_or(target_id = $2), false) as counted from audit_log
      where actor_account_id = $1 and action = 'pupil.field' and outcome = 'ok' and occurred_at > now() - make_interval(mins => $3)
        and (not $4 or after->>'action' = 'delete')`, [e.actorAccount, e.targetId, minutes, clearedOnly])).rows[0];
  const reaches = (r, limit) => !r.counted && r.others + 1 === limit;
  if (e.after?.action === "delete" && reaches(await lately(10, true), LIMITS.clearedIn10Minutes + 1)) {
    return { flag: "high", reason: `details cleared for ${LIMITS.clearedIn10Minutes + 1} pupils in 10 minutes by one person` };
  }
  const hour = await lately(60, false);
  if (reaches(hour, LIMITS.massHigh)) return { flag: "high", reason: `mass change: details of ${LIMITS.massHigh} pupils changed in an hour by one person` };
  if (reaches(hour, LIMITS.massWarn)) return { flag: "warn", reason: `mass change: details of ${LIMITS.massWarn} pupils changed in an hour by one person` };
  return null;
}

/**
 * The flag for an audit row about to be written: { flag, reason } or null.
 * `db` is the connection writing the row, so counts include this transaction.
 */
export async function flagFor(db, e) {
  if (e.flag) return { flag: e.flag, reason: e.flagReason ?? "flagged" };
  const a = e.action;
  if (a === "system.heartbeat") return null;

  if (BULK_EXPORTS.includes(a) && e.outcome !== "refused") {
    const why = [];
    // Volume is counted per kind: requests with requests, downloads with downloads.
    const family = a === "export.download" ? ["export.download"] : ["export.request", "export.school_request"];
    if (e.actorAccount) {
      const young = (await db.query(`select created_at > now() - make_interval(days => $2) as young from account where id = $1`,
        [e.actorAccount, LIMITS.newAccountDays])).rows[0]?.young;
      if (young) why.push(`account under ${LIMITS.newAccountDays} days old`);
      const mine = await count(db, `select count(*)::int n from audit_log where actor_account_id = $1 and action = any($2) and outcome = 'ok'
                                     and occurred_at > now() - interval '24 hours'`, [e.actorAccount, family]);
      if (mine >= LIMITS.accountExportsPerDay) why.push(`${mine + 1} bulk exports by one account in 24 hours`);
    }
    if (e.groupId) {
      const theirs = await count(db, `select count(*)::int n from audit_log where group_id = $1 and action = any($2) and outcome = 'ok'
                                       and occurred_at > now() - interval '24 hours'`, [e.groupId, family]);
      if (theirs >= LIMITS.groupExportsPerDay) why.push(`${theirs + 1} bulk exports in one school in 24 hours`);
    }
    const what = a === "export.download" ? "bulk export downloaded" : "bulk export asked for";
    return why.length ? { flag: "high", reason: `${what}: ${why.join("; ")}` } : { flag: "warn", reason: what };
  }

  if (PEOPLE_READS.includes(a) && e.groupId && e.actorAccount) {
    const groups = await count(db, `select count(distinct g)::int n from (select group_id g from audit_log where actor_account_id = $1 and action = any($2)
                                      and group_id is not null and occurred_at > now() - interval '1 hour' union select $3::uuid) t`,
      [e.actorAccount, PEOPLE_READS, e.groupId]);
    if (groups >= LIMITS.crossSchoolGroups) return { flag: "warn", reason: `people read in ${groups} schools within an hour` };
    return null;
  }

  if (a === "admin.auth" && e.outcome === "refused") return { flag: "warn", reason: "site admin refused" };
  if (a === "account.sign_in" && e.ip && e.actorAccount) {
    const seen = (await db.query(
      `select count(*)::int as before, count(*) filter (where ip = $2::inet)::int as here from audit_log
        where actor_account_id = $1 and action = 'account.sign_in' and occurred_at > now() - interval '90 days'`, [e.actorAccount, e.ip])).rows[0];
    if (seen.before > 0 && seen.here === 0) {
      const admin = (await db.query(`select is_platform_admin from account where id = $1`, [e.actorAccount])).rows[0]?.is_platform_admin;
      return { flag: admin ? "high" : "warn", reason: `${admin ? "site admin " : ""}sign-in from a new address` };
    }
    return null;
  }
  if (a === "admin.installation.update") return { flag: "warn", reason: "who can sign up was changed for the whole installation" };
  if (a.startsWith("canary.")) return { flag: "high", reason: "a canary record or key was used" };
  if (a === "retention.delete" || a.startsWith("cleanup.")) return { flag: "high", reason: "school data deleted" };
  if ((a === "access.mode" || a === "admin.access.mode") && e.after?.mode === "off") return { flag: "high", reason: "pupil data rules switched off" };

  if (a === "pupil.field" && e.outcome !== "refused") return pupilFieldFlag(db, e);

  const size = changeSize(e.after);
  if (size >= LIMITS.massHigh) return { flag: "high", reason: `mass change: ${size} in one action` };
  if (size >= LIMITS.massWarn) return { flag: "warn", reason: `mass change: ${size} in one action` };
  return null;
}

// --- alerts ----------------------------------------------------------------------------

const NEW_SCHOOL = "a new school signed up and waits for your check";
const reasonOf = (r) => r.flag_reason ?? NEW_SCHOOL;

/** One line per event, ids only. */
const line = (r) => `#${r.id} ${new Date(r.occurred_at).toISOString()} ${r.action} (${r.outcome}): ${reasonOf(r)}`
  + `${r.group_id ? `; group ${r.group_id}` : ""}${r.actor_account_id ? `; by account ${r.actor_account_id}` : ""}`
  + `${r.target_type ? `; ${r.target_type} ${r.target_id ?? ""}` : ""}`;

async function postWebhook(url, body) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`webhook answered ${r.status}`);
  return true;
}

/**
 * Whether ntfy can be used with these settings: { on, problem }. Off with no
 * problem when nothing is set. Rule 26: only our own server, never a public
 * one, and always with an access token.
 */
export function ntfyStatus({ url, topic, token } = config.alerts.ntfy) {
  if (!url && !topic && !token) return { on: false, problem: null };
  const missing = Object.entries({ UMS_NTFY_URL: url, UMS_NTFY_TOPIC: topic, UMS_NTFY_TOKEN: token }).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) return { on: false, problem: `${missing.join(" and ")} not set` };
  let u;
  try { u = new URL(url); } catch { return { on: false, problem: "UMS_NTFY_URL is not a web address" }; }
  if (/(^|\.)ntfy\.sh$/i.test(u.hostname)) return { on: false, problem: "UMS_NTFY_URL is the public ntfy server; use our own" };
  // Plain http would show the token to the network: only for a container or this machine.
  const local = !u.hostname.includes(".") || u.hostname === "127.0.0.1";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) return { on: false, problem: "UMS_NTFY_URL must start with https://" };
  return { on: true, problem: null };
}

/** Publishes one message ({ title, message, priority, tags, click }) to our ntfy topic. */
export async function postNtfy(msg, { url, topic, token } = config.alerts.ntfy) {
  const r = await fetch(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ topic, ...msg }) });
  if (!r.ok) throw new Error(`ntfy answered ${r.status}`);
  return true;
}

// ntfy turns a message over 4,096 bytes into an attachment, so only the first few events are listed.
const NTFY_EVENTS = 8;

/**
 * Sends every high flag and new school not yet sent, as one message to each channel that is
 * set up (ntfy, email, webhook), and marks them sent. With none set up, they
 * are written to the server log and marked, so they are not sent again. If
 * every channel that is set up fails, they stay unsent and the next run tries
 * again. Returns the number sent.
 */
export async function sendAlerts(db, { sendMail = send, webhook = postWebhook, ntfy = postNtfy, to = config.alerts.email, url = config.alerts.webhook,
  ntfyOn = ntfyStatus().on, max = 50 } = {}) {
  const c = await db.connect?.() ?? db;
  try {
    await c.query("begin");
    const rows = (await c.query(
      `select id, occurred_at, action, outcome, flag, flag_reason, group_id, actor_account_id, target_type, target_id
         from audit_log where alerted_at is null and (flag = 'high' or action = 'signup.school') order by id limit $1 for update skip locked`, [max])).rows;
    if (!rows.length) { await c.query("commit"); return 0; }
    // High ones first; a message with only new schools says so, at normal priority.
    rows.sort((a, b) => (b.flag === "high") - (a.flag === "high"));
    const high = rows.filter((r) => r.flag === "high").length;
    const subject = `UMS${high ? " alert" : ""}: ${reasonOf(rows[0])}${rows.length > 1 ? ` (+${rows.length - 1} more)` : ""}`;
    const link = high ? `${config.publicUrl}/admin/audit?flag=high`
      : rows.length === 1 ? `${config.publicUrl}/admin/schools/${rows[0].target_id}` : `${config.publicUrl}/admin?verification=unverified`;
    const what = [high && `${high} high-risk event${high === 1 ? "" : "s"}`, rows.length > high && `${rows.length - high} new school${rows.length - high === 1 ? "" : "s"}`].filter(Boolean).join(" and ");
    const text = `UMS (${config.publicUrl}) has ${what} to tell you about:\n\n${rows.map(line).join("\n")}\n\n`
      + `See them in site admin: ${link}`;
    const channels = {
      ntfy: ntfyOn && (() => ntfy({ title: subject, priority: high ? 4 : 3, tags: [high ? "rotating_light" : "school"], click: link,
        message: [`From ${new URL(config.publicUrl).host}`, ...rows.slice(0, NTFY_EVENTS).map(line),
          ...(rows.length > NTFY_EVENTS ? [`...and ${rows.length - NTFY_EVENTS} more`] : [])].join("\n") })),
      email: to && (() => sendMail({ to, subject, text })),
      webhook: url && (() => webhook(url, { source: "ums", url: config.publicUrl, events: rows.map((r) => ({ ...r, reason: reasonOf(r) })) })),
    };
    let ok = false, tried = false;
    for (const [name, go] of Object.entries(channels)) {
      if (!go) continue;
      tried = true;
      try { ok = (await go()) || ok; } catch (e) { console.error(`[alerts] ${name}:`, e.message); }
    }
    if (!tried) for (const r of rows) console.error(`[alerts] ${line(r)}`);
    if (ok || !tried) await c.query(`update audit_log set alerted_at = now() where id = any($1)`, [rows.map((r) => r.id)]);
    await c.query("commit");
    return ok || !tried ? rows.length : 0;
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    if (c !== db) c.release();
  }
}

/**
 * A test message on every channel that is set up, to prove each one works
 * (scripts/test-alert.js). Returns [{ channel, ok, error }].
 */
export async function sendTest({ sendMail = send, webhook = postWebhook, ntfy = postNtfy, to = config.alerts.email, url = config.alerts.webhook,
  ntfySettings = config.alerts.ntfy } = {}) {
  const host = new URL(config.publicUrl).host;
  const title = "UMS test alert", message = `A test from ${host}. Nothing is wrong.`;
  const out = [];
  const attempt = async (channel, go) => {
    try { out.push(await go() ? { channel, ok: true, error: null } : { channel, ok: false, error: "not set up to send" }); }
    catch (e) { out.push({ channel, ok: false, error: e.message }); }
  };
  const n = ntfyStatus(ntfySettings);
  if (n.on) await attempt("ntfy", () => ntfy({ title, message, priority: 4, tags: ["white_check_mark"], click: `${config.publicUrl}/admin/audit` }, ntfySettings));
  else if (n.problem) out.push({ channel: "ntfy", ok: false, error: n.problem });
  if (to) await attempt("email", () => sendMail({ to, subject: title, text: message }));
  if (url) await attempt("webhook", () => webhook(url, { source: "ums", url: config.publicUrl, test: true, events: [] }));
  return out;
}

// --- heartbeat -------------------------------------------------------------------------

/** The newest audit row's time and how quiet the log has been. Rows copied from Keycloak don't count: they carry their own, older time. */
export async function heartbeatStatus(db) {
  const last = (await db.query(`select occurred_at from audit_log where source_id is null order by id desc limit 1`)).rows[0]?.occurred_at ?? null;
  const quiet = last ? (Date.now() - new Date(last).getTime()) / 3600_000 : null;
  return { last_event_at: last, quiet_hours: quiet === null ? null : Math.round(quiet * 10) / 10,
    ok: quiet !== null && quiet < LIMITS.silentHours };
}

/**
 * Writes this hour's heartbeat row. If the log had been silent for 24 hours
 * or more, the row is flagged high, so the gap is alerted.
 */
export async function beat(db) {
  const { last_event_at, quiet_hours } = await heartbeatStatus(db);
  const silent = last_event_at && quiet_hours >= LIMITS.silentHours;
  await db.query(
    `insert into audit_log (capacity, via_app, action, outcome, after, flag, flag_reason) values ('system','ums','system.heartbeat','ok',$1,$2,$3)`,
    [JSON.stringify({ quiet_hours }), silent ? "high" : null, silent ? `audit log was silent for ${Math.floor(quiet_hours)} hours` : null]);
  return { silent: Boolean(silent), quiet_hours };
}

/** Starts the hourly heartbeat and the alert sender (every 30 seconds). */
export function startAlerts(pool) {
  const { problem } = ntfyStatus();
  if (problem) console.error(`[alerts] ntfy is off: ${problem}`);
  const run = (what, fn) => fn().catch((e) => console.error(`[alerts] ${what}:`, e.message));
  run("heartbeat", () => beat(pool));
  setInterval(() => run("heartbeat", () => beat(pool)), 3600_000).unref();
  setInterval(() => run("send", () => sendAlerts(pool)), config.alerts.sendSeconds * 1000).unref();
}
