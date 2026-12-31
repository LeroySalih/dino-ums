// Emails to parents about a change (design rule 25; the parent permission
// process, "We change the terms or the notice"; Leroy, Dec 28 2026).
//
// A site admin writes the email at Site admin > Emails to parents, checks it,
// and sends it to every parent who agreed to our terms. An important change
// must start at least NOTICE_DAYS after the email. A child's account made by a
// parent has no address, so the parent is told for the child (rule 29). Pupils
// who signed up alone are not emailed from here.
//
// The sender works through one row per parent (parent_change_email_to), so a
// restart or a mail server that is down only delays the rest: it tries again
// every RETRY_MINUTES, MAX_TRIES times. Only service emails: never adverts (rule 4).
import { config } from "./config.js";
import { pool } from "./db.js";
import { mailConfigured, send } from "./mailer.js";
import { why } from "./why.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

export const NOTICE_DAYS = 30;
export const RETRY_MINUTES = 10;
export const MAX_TRIES = 5;
const DAY = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isoDay = (d) => d.toISOString().slice(0, 10);
export const longDay = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
/** The first day an important change may start if its email goes today. */
export const earliestStart = (now = new Date()) => isoDay(new Date(now.getTime() + NOTICE_DAYS * DAY));

// Parents with an open account and an address, who agreed to our terms: their
// own parent account, or a link to a child. Never a pupil.
const PARENTS = `
  from account a
 where a.status = 'active' and a.email is not null and a.self_signed_up_at is null and a.home_parent_account_id is null
   and exists (select 1 from legal_acceptance l where l.account_id = a.id)
   and (a.parent_signed_up_at is not null
     or exists (select 1 from person p join guardianship g on g.guardian_person_id = p.id and g.status = 'active' where p.account_id = a.id))`;

/** What the site admin typed, checked. Throws 400 with the problem in plain words. */
export function checkChangeEmail(b, now = new Date()) {
  const subject = String(b?.subject ?? "").replace(/\s+/g, " ").trim();
  const body = String(b?.body ?? "").replace(/\r\n?/g, "\n").trim();
  const startsOn = String(b?.starts_on ?? "").trim() || null;
  const bad = (m) => fail(400, "bad_request", m);
  if (!["small", "important"].includes(b?.kind)) throw bad("Choose whether the change is small or important.");
  if (!UUID.test(b?.id ?? "")) throw bad("This form is out of date. Reload the page and try again.");
  if (!subject || subject.length > 120) throw bad("Type a subject of at most 120 characters.");
  if (body.length < 20 || body.length > 5000) throw bad("Say what changes, in 20 to 5,000 characters.");
  const day = startsOn && /^\d{4}-\d{2}-\d{2}$/.test(startsOn) ? new Date(`${startsOn}T00:00:00Z`) : null;
  if (startsOn && (!day || Number.isNaN(day.getTime()) || isoDay(day) !== startsOn)) throw bad("Type the start date as a real date.");
  const important = b.kind === "important";
  if (important && !startsOn) throw bad("An important change needs a start date.");
  if (important && startsOn < earliestStart(now)) {
    throw bad(`An important change starts at least ${NOTICE_DAYS} days after the email. The first day it can start is ${longDay(earliestStart(now))}.`);
  }
  return { id: b.id.toLowerCase(), important, subject, body, starts_on: startsOn };
}

/** The email a parent gets. No name, username or child's detail in it. */
export function changeEmailText(e) {
  return `${e.body}\n\n`
    + (e.starts_on ? `This change starts on ${longDay(e.starts_on)}.\n\n` : "")
    + (e.important ? `If you don't agree, you can end your permission for your child's account, or close your own account, at any time: ${config.publicUrl}/account\n\n` : "")
    + `Questions? Email ${config.privacyEmail}.\n\n`
    + `We sent you this email because you have a parent account on mr-salih.org. It is a service email about your account.\n`;
}

/** How many parents an email would go to now. */
export const parentCount = async (db) => (await db.query(`select count(*)::int as n ${PARENTS}`)).rows[0].n;

/** Queues a checked email for every parent, in the caller's transaction. The same id twice is refused. */
export async function queueChangeEmail(db, e, { createdBy = null } = {}) {
  if (!mailConfigured()) throw fail(409, "no_mail", "Email is not set up on this server, so nothing was sent.");
  const made = await db.query(
    `insert into parent_change_email (id, important, subject, body, starts_on, created_by) values ($1,$2,$3,$4,$5,$6) on conflict (id) do nothing`,
    [e.id, e.important, e.subject, e.body, e.starts_on, createdBy]);
  if (!made.rowCount) throw fail(409, "already_sent", "This email was already sent. Nothing was sent again.");
  const n = (await db.query(`insert into parent_change_email_to (email_id, account_id) select $1::uuid, a.id ${PARENTS}`, [e.id])).rowCount;
  if (!n) throw fail(409, "no_parents", "There are no parents to email, so nothing was sent.");
  return { id: e.id, parents: n };
}

/** The emails sent from here, newest first, with how far each has got. */
export async function changeEmails(db) {
  return (await db.query(
    `select e.id, e.important, e.subject, to_char(e.starts_on, 'YYYY-MM-DD') as starts_on, e.created_at,
            count(*) filter (where t.sent_at is not null)::int as sent,
            count(*) filter (where t.sent_at is null and a.status = 'active' and a.email is not null and t.attempts < $1)::int as waiting,
            count(*) filter (where t.sent_at is null and a.status = 'active' and a.email is not null and t.attempts >= $1)::int as failed
       from parent_change_email e left join parent_change_email_to t on t.email_id = e.id left join account a on a.id = t.account_id
      group by e.id order by e.created_at desc limit 100`, [MAX_TRIES])).rows;
}

/** Sends what is waiting, one at a time. Returns { sent, failed }. */
export async function sendWaiting({ now = new Date(), sendMail = send } = {}) {
  const out = { sent: 0, failed: 0 };
  if (!mailConfigured()) return out;
  for (;;) {
    // Claimed before it goes, so two UMS processes never send the same one.
    const r = (await pool.query(
      `update parent_change_email_to t set tried_at = $1, attempts = t.attempts + 1
         from parent_change_email e, account a
        where (t.email_id, t.account_id) = (
                select w.email_id, w.account_id from parent_change_email_to w join account wa on wa.id = w.account_id and wa.status = 'active' and wa.email is not null
                 where w.sent_at is null and w.attempts < $2 and (w.tried_at is null or w.tried_at < $1::timestamptz - make_interval(mins => $3))
                 order by w.tried_at nulls first limit 1 for update of w skip locked)
          and e.id = t.email_id and a.id = t.account_id
       returning t.email_id, t.account_id, a.email::text as email, e.important, e.subject, e.body, to_char(e.starts_on, 'YYYY-MM-DD') as starts_on`,
      [now, MAX_TRIES, RETRY_MINUTES])).rows[0];
    if (!r) return out;
    let ok = false;
    try { ok = (await sendMail({ to: r.email, subject: r.subject, text: changeEmailText(r) })) !== false; } catch (e) {
      console.error(`[parent-emails] account ${r.account_id}: not sent (${e.responseCode ?? e.code ?? "error"})`); // the message may hold the address
    }
    if (ok) await pool.query(`update parent_change_email_to set sent_at = now() where email_id = $1 and account_id = $2`, [r.email_id, r.account_id]);
    out[ok ? "sent" : "failed"]++;
  }
}

let running = null;
/** Starts sending in the background, unless it is running already. */
export function sendSoon() {
  running ??= sendWaiting().then((r) => { if (r.sent || r.failed) console.log(`[parent-emails] sent ${r.sent}, not sent ${r.failed}`); })
    .catch((e) => console.error("[parent-emails]", why(e))).finally(() => { running = null; });
  return running;
}

/** Carries on after a restart, and tries again what the mail server refused. */
export function startParentEmails() {
  setTimeout(sendSoon, 30_000).unref();
  setInterval(sendSoon, RETRY_MINUTES * 60_000).unref();
}
