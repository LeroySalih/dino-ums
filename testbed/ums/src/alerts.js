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
//   - bulk exports (warn), and high when unusual: a second from one school in
//     24 hours, whoever asks (rules 14 and 15), a fourth by one account across
//     schools, or any by an account under 7 days old
//   - reads of people across several schools by one account in an hour
//   - refused site admin sign-ins, and UMS sign-ins from a new address
//   - mass changes (25+ people or rows in one action; 200+ is high), one person
//     changing the details of 25 or more pupils in an hour (200 is high) or
//     clearing them for more than 30 in 10 minutes (high), data
//     deletion sweeps, pupil data rules switched off, and any canary.* row
//     (bait records and keys, GDPR day 2)
//   - the sign-in flows being changed (warn)
//   - more than 30 pupils deleted, archived or moved by one person in 10 minutes
//     (high, rule 15; pupilsFlag, below)
//   - 20 or more failed sign-ins from one address across 5 or more usernames in
//     10 minutes (high, rule 15; src/keycloakevents.js)
//   - an app that has not read the archived accounts for 24 hours (high, rule 15; below)
//   - the server's disk, connections or a database nearly full (high; src/serverlimits.js)
//   - no heartbeat for 30 minutes (below)
// A new school signing up is no warning sign and gets no flag, but is sent on
// the same channels, because it waits for Leroy to verify it (Dec 22 2026).
//
// The heartbeat (rule 15): the server writes a system.heartbeat row every 15
// minutes, so a gap means UMS was down or could not write its log. After 30
// minutes without one, a running UMS that can't write its log sends an alert
// straight to the channels, and a UMS that was down flags the gap when it is
// back. While UMS is down only something outside it can tell: GET /health
// shows the newest heartbeat for the dashboard app to watch.
import { config } from "./config.js";
import { mailConfigured, send } from "./mailer.js";
import { why } from "./why.js";

export const BULK_EXPORTS = ["export.request", "export.school_request", "export.download"];
export const LIMITS = Object.freeze({
  schoolExportsPerDay: 1,    // a 2nd bulk export from one school in 24 hours is high (rules 14 and 15)
  accountExportsPerDay: 3,   // a 4th by one account in 24 hours, whichever schools, is high
  newAccountDays: 7,         // bulk exports by accounts younger than this are high
  crossSchoolGroups: 3,      // people reads in this many school groups in an hour
  massWarn: 25, massHigh: 200,
  clearedIn10Minutes: 30,    // pupil details cleared for more pupils than this by one person is high
  pupilsIn10Minutes: 30,     // more pupils than this deleted, archived or moved by one person is high (rule 15)
  failedSignIns: 20, failedUsernames: 5, // from one address in 10 minutes is high (rule 15)
  appSyncHours: 24,          // an app that has not read the archived accounts for this long is high (rule 15)
  heartbeatMinutes: 15,
  silentMinutes: 30,         // no heartbeat for this long is high (rule 15)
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
 * More than 30 pupils deleted, archived or moved by one person in 10 minutes
 * (rule 15). Triggers note every pupil changed (migration 052); this puts the
 * audit row's actor on those from this transaction, then counts. Flagged as the
 * count passes the limit, not on every row after it.
 */
async function pupilsFlag(db, e) {
  if (!e.actorAccount || (e.outcome ?? "ok") !== "ok") return null;
  const mine = (await db.query(
    `update pupil_change set actor_account_id = $1
      where txid = pg_current_xact_id_if_assigned() and occurred_at = now() and actor_account_id is null returning id`, [e.actorAccount])).rows.map((r) => r.id);
  if (!mine.length) return null;
  // One at a time per person, so changes made at the same moment are all counted.
  await db.query(`select pg_advisory_xact_lock(hashtextextended('pupil-change:' || $1::text, 0))`, [e.actorAccount]);
  const n = (await db.query(
    `select count(distinct person_id)::int as total, count(distinct person_id) filter (where not id = any($2::bigint[]))::int as before
       from pupil_change where actor_account_id = $1 and occurred_at > now() - interval '10 minutes'`, [e.actorAccount, mine])).rows[0];
  if (n.before > LIMITS.pupilsIn10Minutes || n.total <= LIMITS.pupilsIn10Minutes) return null;
  return { flag: "high", reason: `mass change: ${n.total} pupils deleted, archived or moved in 10 minutes by one person` };
}

/** Changes to who, or which app, can see pupils' data (src/access.js). */
const ACCESS_CHANGES = ["access.mode", "access.rules", "access.field_group", "access.field_group.remove", "access.app_scopes", "access.app_approval"];

/** The flag for an audit row about to be written: { flag, reason } or null. */
export async function flagFor(db, e) {
  const pupils = await pupilsFlag(db, e), other = await rowFlag(db, e);
  if (pupils && other?.flag === "high") return { flag: "high", reason: `${other.reason}; ${pupils.reason}` };
  return pupils ?? other;
}

/**
 * The flag for an audit row about to be written: { flag, reason } or null.
 * `db` is the connection writing the row, so counts include this transaction.
 */
async function rowFlag(db, e) {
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
    const school = e.after?.school_id ?? null;
    if (school || e.groupId) {
      // One at a time per school, so two exports at the same moment can't both count as the first.
      await db.query(`select pg_advisory_xact_lock(hashtextextended('bulk-export:' || $1::text, 0))`, [school ?? e.groupId]);
      // Rows with no school (from before it was kept) count for their whole group.
      const theirs = await count(db, `select count(*)::int n from audit_log where action = any($3) and outcome = 'ok' and occurred_at > now() - interval '24 hours'
                                       and (after->>'school_id' = $1::text or (group_id = $2 and (after->>'school_id' is null or $1::text is null)))`,
        [school, e.groupId ?? null, family]);
      if (theirs >= LIMITS.schoolExportsPerDay) why.push(`${theirs + 1} bulk exports from one school in 24 hours`);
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
  if (a === "admin.installation.update") return { flag: "warn", reason: "the sign-in flows were changed" };
  if (a === "access.cross_school") {
    const before = await count(db, `select count(*)::int n from audit_log where actor_account_id = $1 and action = $2 and flag = 'high'
                                     and occurred_at > now() - interval '10 minutes'`, [e.actorAccount, a]);
    return { flag: before ? "warn" : "high", reason: `refused: a ${e.targetType} at a school that is not theirs` };
  }
  if (a === "school.breach_contact") return { flag: "warn", reason: "a school's breach contact was changed" };
  if (ACCESS_CHANGES.includes(a) && !(a === "access.mode" && e.after?.mode === "off")) return { flag: "warn", reason: "who can see pupils' data was changed" };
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

const CANARY = "canary.tripped";

/** One line per event, ids only. A canary's label is ours, from when it was planted. */
const line = (r) => `#${r.id} ${new Date(r.occurred_at).toISOString()} ${r.action} (${r.outcome}): ${reasonOf(r)}${r.label ? ` (${r.label})` : ""}`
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

/** The names of the channels that are set up. An email address is no use without a mail server. */
function channelsOn({ sendMail = send, to = config.alerts.email, url = config.alerts.webhook, ntfyOn = ntfyStatus().on } = {}) {
  return [ntfyOn && "ntfy", to && (sendMail !== send || mailConfigured()) && "email", url && "webhook"].filter(Boolean);
}

/** For site admin: { on, problems, waiting }: where alerts go, what is wrong with a setting, and how many wait to be sent. */
export async function alertChannels(db) {
  const problems = [];
  const { problem } = ntfyStatus();
  if (problem) problems.push(`ntfy is off: ${problem}`);
  if (config.alerts.email && !mailConfigured()) problems.push("email is off: UMS_ALERT_EMAIL is set, but no mail server is (UMS_SMTP_HOST)");
  return { on: channelsOn(), problems, waiting: await count(db, `select count(*)::int n from audit_log where ${UNSENT}`, []) };
}

/** The alert email, one to each address: UMS_ALERT_EMAIL may hold several, and an email goes to one person. */
async function emailEach(sendMail, to, mail) {
  let ok = false, failed = null;
  for (const one of String(to).split(/[\s,;]+/).filter(Boolean)) {
    try { ok = (await sendMail({ to: one, ...mail })) || ok; } catch (e) { failed = e; }
  }
  if (!ok && failed) throw failed;
  return ok;
}

/**
 * Sends one alert to every channel that is set up. Returns { ok, tried }:
 * whether one of them took it, and whether any is set up.
 */
async function deliver({ subject, text, push, body }, channels = {}) {
  const { sendMail = send, webhook = postWebhook, ntfy = postNtfy, to = config.alerts.email, url = config.alerts.webhook } = channels;
  const ways = {
    ntfy: () => ntfy({ title: subject, ...push }),
    email: () => emailEach(sendMail, to, { subject, text }),
    webhook: () => webhook(url, { source: "ums", url: config.publicUrl, ...body }),
  };
  let ok = false, tried = false;
  for (const name of channelsOn(channels)) {
    const go = ways[name];
    tried = true;
    try { ok = (await go()) || ok; } catch (e) { console.error(`[alerts] ${name}:`, why(e)); }
  }
  return { ok, tried };
}

const UNSENT = "alerted_at is null and (flag = 'high' or action = 'signup.school')";
const COLUMNS = `id, occurred_at, action, outcome, flag, flag_reason, group_id, actor_account_id, target_type, target_id,
  case when action = '${CANARY}' then after->>'label' end as label`;

/** No channel is set up: each waiting alert goes to the server log once (after a restart, the last day's again). */
let loggedTo = null;
async function logUnsent(db, max) {
  const rows = (await db.query(`select ${COLUMNS} from audit_log where ${UNSENT}
      and case when $1::bigint is null then occurred_at > now() - interval '1 day' else id > $1 end order by id limit $2`, [loggedTo, max])).rows;
  for (const r of rows) { console.error(`[alerts] not sent, nowhere to send it: ${line(r)}`); loggedTo = r.id; }
}

/**
 * Sends every high flag and new school not yet sent, as one message to each channel that is
 * set up (ntfy, email, webhook). They count as sent once one channel has taken
 * them, and are not sent again on any. If every channel fails, or none is set
 * up, they stay unsent and the next run tries again. Returns the number sent.
 */
export async function sendAlerts(db, { max = 50, ...channels } = {}) {
  if (!channelsOn(channels).length) { await logUnsent(db, max); return 0; }
  const c = await db.connect?.() ?? db;
  try {
    await c.query("begin");
    const rows = (await c.query(
      `select ${COLUMNS} from audit_log where ${UNSENT} order by id limit $1 for update skip locked`, [max])).rows;
    if (!rows.length) { await c.query("commit"); return 0; }
    // Canaries first, then the other high ones; a message with only new schools says so, at normal priority.
    const weight = (r) => (r.action === CANARY ? 2 : r.flag === "high" ? 1 : 0);
    rows.sort((a, b) => weight(b) - weight(a));
    const canary = rows[0].action === CANARY;
    const high = rows.filter((r) => r.flag === "high").length;
    const subject = `UMS${high ? " alert" : ""}: ${reasonOf(rows[0])}${rows.length > 1 ? ` (+${rows.length - 1} more)` : ""}`;
    const link = canary ? `${config.publicUrl}/admin/installation#canaries` : high ? `${config.publicUrl}/admin/audit?flag=high`
      : rows.length === 1 ? `${config.publicUrl}/admin/schools/${rows[0].target_id}` : `${config.publicUrl}/admin?verification=unverified`;
    const what = [high && `${high} high-risk event${high === 1 ? "" : "s"}`, rows.length > high && `${rows.length - high} new school${rows.length - high === 1 ? "" : "s"}`].filter(Boolean).join(" and ");
    const text = `UMS (${config.publicUrl}) has ${what} to tell you about:\n\n${rows.map(line).join("\n")}\n\n`
      + (canary ? "Nothing legitimate uses a canary, so the database or a server file may have been copied. UMS refused it. See when it was used, "
        + `what was asked for and the address it came from, then follow the breach plan: ${link}` : `See them in site admin: ${link}`);
    const { ok } = await deliver({ subject, text,
      push: { priority: canary ? 5 : high ? 4 : 3, tags: [high ? "rotating_light" : "school"], click: link,
        message: [`From ${new URL(config.publicUrl).host}`, ...rows.slice(0, NTFY_EVENTS).map(line),
          ...(rows.length > NTFY_EVENTS ? [`...and ${rows.length - NTFY_EVENTS} more`] : []),
          ...(canary ? ["The database or a server file may have been copied. See the breach plan."] : [])].join("\n") },
      body: { events: rows.map((r) => ({ ...r, reason: reasonOf(r) })) } }, channels);
    if (ok) await c.query(`update audit_log set alerted_at = now() where id = any($1)`, [rows.map((r) => r.id)]);
    await c.query("commit");
    return ok ? rows.length : 0;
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
  if (to) await attempt("email", () => emailEach(sendMail, to, { subject: title, text: message }));
  if (url) await attempt("webhook", () => webhook(url, { source: "ums", url: config.publicUrl, test: true, events: [] }));
  return out;
}

// --- apps that stop syncing ---------------------------------------------------------------

/**
 * Approved apps that people use and that have not read the archived and removed
 * accounts (GET /v1/apps/changes) for 24 hours. One that never has counts from
 * when it was first used. Apps that keep no personal data have nothing to sync.
 */
export async function appsNotSyncing(db) {
  return (await db.query(
    `select a.code, a.name, a.changes_read_at, a.sync_alerted_at from app a
      cross join lateral (select min(t) as first_used from (
        select sa.changed_at as t from school_app sa join school s on s.id = sa.school_id where sa.app_code = a.code and sa.enabled and s.status = 'active'
        union all select x.granted_at from app_access x where x.app_code = a.code and x.status = 'active') u) u
      where a.code not in ('ums','ums-admin') and a.status = 'active' and a.approved and a.data_mode = 'school_agreement'
        and u.first_used is not null and coalesce(a.changes_read_at, u.first_used) < now() - make_interval(hours => $1)
      order by a.code`, [LIMITS.appSyncHours])).rows;
}

/** Writes a high flag for each app that has newly stopped syncing, once until it syncs again. Returns their codes. */
export async function flagAppsNotSyncing(db) {
  const flagged = [];
  for (const a of await appsNotSyncing(db)) {
    if (a.sync_alerted_at) continue;
    // One statement, so the mark and the row are saved together.
    const r = await db.query(
      `with marked as (update app set sync_alerted_at = now() where code = $1 and sync_alerted_at is null returning code)
       insert into audit_log (capacity, via_app, action, outcome, after, flag, flag_reason)
       select 'system', 'ums', 'app.not_syncing', 'error', $2, 'high', $3 from marked`,
      [a.code, JSON.stringify({ app: a.code, last_read_at: a.changes_read_at }),
        `app ${a.code} has ${a.changes_read_at ? `not read the archived accounts for ${LIMITS.appSyncHours} hours` : "never read the archived accounts"}`]);
    if (r.rowCount) flagged.push(a.code);
  }
  return flagged;
}

/** Deletes the short-lived rows that only count the last minutes (migration 052). */
export async function sweepCounts(db) {
  await db.query(`delete from pupil_change where occurred_at < now() - interval '1 day'`);
  await db.query(`delete from failed_sign_in where occurred_at < now() - interval '1 day'`);
}

// --- heartbeat -------------------------------------------------------------------------

/**
 * When the last heartbeat was, and whether that is under 30 minutes ago (`ok`).
 * Also the newest audit row's time and how quiet the log has been; rows copied
 * from Keycloak don't count there: they carry their own, older time.
 */
export async function heartbeatStatus(db) {
  const newest = async (where) => (await db.query(`select occurred_at from audit_log where ${where} order by id desc limit 1`)).rows[0]?.occurred_at ?? null;
  const since = (t, ms) => (t ? Math.round((Date.now() - new Date(t).getTime()) / ms * 10) / 10 : null);
  const last = await newest("source_id is null"), beatAt = await newest("action = 'system.heartbeat'");
  const minutes = since(beatAt, 60_000);
  return { last_event_at: last, quiet_hours: since(last, 3600_000), last_heartbeat_at: beatAt, heartbeat_minutes: minutes,
    ok: minutes !== null && minutes < LIMITS.silentMinutes };
}

/**
 * Writes a heartbeat row. If there had been none for 30 minutes or more, the
 * row is flagged high, so the gap is alerted.
 */
export async function beat(db) {
  const { heartbeat_minutes } = await heartbeatStatus(db);
  const silent = heartbeat_minutes !== null && heartbeat_minutes >= LIMITS.silentMinutes;
  await db.query(
    `insert into audit_log (capacity, via_app, action, outcome, after, flag, flag_reason) values ('system','ums','system.heartbeat','ok',$1,$2,$3)`,
    [JSON.stringify({ heartbeat_minutes }), silent ? "high" : null, silent ? `no heartbeat for ${Math.floor(heartbeat_minutes)} minutes` : null]);
  return { silent, heartbeat_minutes };
}

const BEAT_TIMEOUT_MS = 30_000;

/**
 * The heartbeat as the server runs it: each call beats once and returns how
 * long to wait before the next, 15 minutes, or 1 minute after a failure. When
 * it has failed for 30 minutes, an alert goes straight to the channels, once,
 * because it can't be written to the log first.
 */
export function heart(db, { now = Date.now, timeoutMs = BEAT_TIMEOUT_MS, ...channels } = {}) {
  let lastOk = now(), told = false;
  return async () => {
    let timer;
    try {
      await Promise.race([beat(db), new Promise((_, no) => { timer = setTimeout(() => no(new Error("timed out")), timeoutMs); })]);
      lastOk = now();
      told = false;
      return LIMITS.heartbeatMinutes * 60_000;
    } catch (e) {
      console.error("[alerts] heartbeat:", why(e));
      const minutes = Math.floor((now() - lastOk) / 60_000);
      if (!told && minutes >= LIMITS.silentMinutes) {
        const host = new URL(config.publicUrl).host, reason = `no heartbeat for ${minutes} minutes`;
        const message = `UMS on ${host} is running but can't write its audit log. Check its database.`;
        const { ok, tried } = await deliver({ subject: `UMS alert: ${reason}`, text: message,
          push: { message, priority: 4, tags: ["rotating_light"] },
          body: { events: [{ action: "system.heartbeat", outcome: "error", flag: "high", reason }] } }, channels);
        told = ok || !tried;
      }
      return 60_000;
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * Starts the heartbeat (every 15 minutes), the alert sender (every 30 seconds)
 * and the check for apps that stopped syncing (every hour; the first an hour
 * after the start, so apps can sync again after UMS was down).
 */
export function startAlerts(pool) {
  const { problem } = ntfyStatus();
  if (problem) console.error(`[alerts] ntfy is off: ${problem}`);
  const beatOnce = heart(pool);
  const go = async () => { setTimeout(go, await beatOnce()).unref(); };
  go();
  setInterval(() => sendAlerts(pool).catch((e) => console.error("[alerts] send:", why(e))), config.alerts.sendSeconds * 1000).unref();
  setInterval(() => flagAppsNotSyncing(pool).catch((e) => console.error("[alerts] apps:", why(e))), 3600_000).unref();
  setInterval(() => sweepCounts(pool).catch((e) => console.error("[alerts] sweep:", why(e))), 3600_000).unref();
}
