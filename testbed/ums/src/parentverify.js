// The email that asks a parent to confirm the address a school typed for them, and the pages behind
// its links (Leroy, Dec 30 2026; docs/design/24-parent-emails.md).
//
// Leroy: "the email should name the child, with 3 links, verified, report an issue and unsubscribe to
// updates." It is the only email that goes to an address nobody has confirmed, and the only one
// that names a child: by first name, with the school, never in the subject.
//
// Before an address counts as verified, the parent types the child's username (Leroy, Dec 30 2026), so a
// stranger at a mistyped address can't. Where that is missing or holds the child's name they type a short code
// the school gives them, and only the code works (checkWith). The class is shown after that, not before.
// Then the parent chooses a password and is linked to the child, on the same page.
//
//   /parent-email/:token/verified | report | unsubscribe | account     public, src/web.js mounts it
//
// Opening a link does nothing: some mail systems open links by themselves. Each page has a button.
// Only a hash of the link's code is kept. Every email has its own, and it dies with the address.
import express from "express";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { config } from "./config.js";
import { pool, tx } from "./db.js";
import { requirePupilData, requireWritable } from "./agreements.js";
import { agreeBox, currentVersions, parseAgree, shell } from "./legal.js";
import { fingerprints } from "./fieldcrypt.js";
import { installation } from "./installation.js";
import * as keycloak from "./keycloak.js";
import { isPreview, mailConfigured, send } from "./mailer.js";
import { audit } from "./people.js";
import { BOXES, addressOf, classContacts } from "./parentcontacts.js";
import { isPupilAccount, linkParent, schoolAdminEmails } from "./parents.js";
import { normaliseLogin, parentsWelcome } from "./signup.js";
import { why } from "./why.js";

const fail = (status, code, message, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const hash = (token) => createHash("sha256").update(`parent-email:${token}`).digest("hex");

/**
 * On only on the preview, whose emails all stay in its own mailbox (src/mailer.js), so Leroy can try it (Dec 30
 * 2026). Off everywhere else, whatever is set, until the school agreement and privacy wording that cover it are
 * approved (what the parent types is settled: Leroy, Dec 30 2026). To open it, change this one line; addresses typed before then need a fresh KEEP_DAYS first.
 * While it is off there is no send button, no email goes and the links answer as dead ones.
 */
export const mayAsk = (env = process.env) => isPreview(env) && env.UMS_PARENT_EMAILS === "on";
export const asking = { on: mayAsk() };

/** How long the "verified" link works. The other two work for as long as the school keeps the address. */
export const LINK_DAYS = 14;
/**
 * A teacher may send again when it is needed (Leroy, Dec 30 2026), up to this many emails to one address in
 * 24 hours, and MAX_EMAILS in all. Then staff check the address and type it again, which starts the count again. The class button leaves out who got one in that time unless the teacher includes them (sentToday).
 * Every email's own link works for its LINK_DAYS, so it doesn't matter which one the parent opens.
 */
export const DAY_LIMIT = 3;
export const MAX_EMAILS = 10;
/** Two presses this close together are one. */
export const SECONDS_BETWEEN = 60;
/** Wrong answers for one address in all, over every email and link it got. Then staff must check it and type it again. */
export const ADDRESS_TRIES = 5;
/** An address nobody confirms is deleted this long after it was typed, or last written to. */
export const KEEP_DAYS = 30;
export const REASONS = { wrong_person: "Not this child's parent", other: "Something is wrong" };
const MAX_TRIES = 5, RETRY_MINUTES = 5;

/** Why an address gets no email: [in full, in the count after a press]. */
export const SKIPPED = {
  verified: ["Already verified", "already verified"],
  blocked: ["A school admin has blocked parents for this pupil", "parents blocked for the pupil"],
  reported: ["The person who got the email reported a problem. Check the address with the parent, and change it here", "reported as a problem"],
  unsubscribed: ["They asked not to get emails", "asked not to get emails"],
  no_name: ["This pupil has no first name in UMS, so the parent couldn't tell who the email is about. Ask a school admin to add it", "no first name in UMS for the pupil"],
  waiting: ["An email is on its way", "an email already on its way"],
  tries: ["Too many wrong tries at the username or code. Check the address with the parent. If it is right, clear it, save, and type it again", "too many wrong answers"],
  limit: [`This address got ${DAY_LIMIT} emails in the last 24 hours. That is the most in one day, in case it belongs to someone else. Ask the parent to look in junk mail, or send again tomorrow`, `already ${DAY_LIMIT} emails in 24 hours`],
  many: [`This address got ${MAX_EMAILS} emails and nobody confirmed it, so it may be wrong. Check it with the parent. If it is right, clear it, save, and type it again. Then you can send again`, `no answer to ${MAX_EMAILS} emails`],
  just: ["An email went less than a minute ago. Wait a minute, then try again", "sent less than a minute ago"],
  recent: ["Sent in the last 24 hours", "sent in the last 24 hours"],
  unticked: ["Not ticked", "not ticked"],
  locked: ["Locked by a school admin", "box locked by a school admin"],
};

/** Why this saved address can't get the email now, a key of SKIPPED, or null when it can. `at` is one box of classContacts(). */
export function whyNot(pupil, at, now = new Date()) {
  if (at.verified_at) return "verified";
  if (pupil.blocked) return "blocked";
  if (at.reported) return "reported";
  if (at.unsubscribed) return "unsubscribed";
  if (!pupil.given_name) return "no_name";
  if (at.waiting) return "waiting";
  if (at.tries >= ADDRESS_TRIES) return "tries";
  if (at.last_sent_at && now - new Date(at.last_sent_at) < SECONDS_BETWEEN * 1000) return "just";
  if (at.emails >= MAX_EMAILS) return "many";
  if (at.emails_today >= DAY_LIMIT) return "limit";
  return null;
}
/** It got an email in the last 24 hours: may get another, but the class button asks first. */
export const sentToday = (at) => at.emails_today > 0;
/** The same in words, or null. */
export const cantSend = (...x) => SKIPPED[whyNot(...x)]?.[0] ?? null;

const letters = (s) => String(s ?? "").normalize("NFKD").toLowerCase().replace(/[^\p{L}]/gu, "");
/**
 * What the parent of this pupil types: "username", <school>.<pupil ID> too, or "code" where there is no
 * username or it holds a part of the pupil's name, because the email gives the first name. A part is any
 * three letters in a row of a first or family name, or the whole of a two-letter name. One letter is none, so the
 * initials in an ID UMS made (ae47) don't count. The school's own code in front doesn't either.
 */
export function checkWith({ username, given_name, family_name, school_code }) {
  if (!username || username.includes("@")) return "code";
  const own = username.toLowerCase(), front = `${school_code ?? ""}.`.toLowerCase();
  const u = letters(front.length > 1 && own.startsWith(front) ? own.slice(front.length) : own), parts = `${given_name ?? ""} ${family_name ?? ""}`.split(/[\s'’-]+/).map(letters).filter((x) => x.length > 1);
  const held = (x) => (x.length < 3 ? u.includes(x) : [...x].some((_, i) => i + 3 <= x.length && u.includes(x.slice(i, i + 3))));
  return parts.some(held) ? "code" : "username";
}
const CODE_LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
/** A pupil's short code, "ABCD-EFGH", newest key first. Worked out from the field key, so it is kept nowhere. */
const codesFor = (pupilId) => fingerprints(pupilId, "parent-check-code").map((f) =>
  [...createHash("sha256").update(f).digest().subarray(0, 8)].map((b) => CODE_LETTERS[b % CODE_LETTERS.length]).join("").replace(/^(.{4})/, "$1-"));
export const codeFor = (pupilId) => codesFor(pupilId)[0];
const same = (a, b) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
function rightAnswer(l, typed) {
  if (checkWith(l) === "username") return same(normaliseLogin(typed), l.username.toLowerCase());
  const t = String(typed ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return codesFor(l.pupil_person_id).some((c) => same(t, c.replace("-", "")));
}

const COMMON = ["gmail.com", "googlemail.com", "hotmail.com", "hotmail.co.uk", "outlook.com", "live.co.uk", "yahoo.com", "yahoo.co.uk", "icloud.com", "btinternet.com", "sky.com"];
const REAL = ["mail.com", "email.com", "ymail.com", "yahoo.co", "live.com", "me.com"]; // close to one above, and real
/** One letter missing, extra or different, or two next to each other the wrong way round. */
function oneSlip(a, b) {
  let i = 0, j = 0;
  while (i < a.length && a[i] === b[i]) i++;
  while (j < Math.min(a.length, b.length) - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  const x = a.slice(i, a.length - j), y = b.slice(i, b.length - j);
  return (x.length <= 1 && y.length <= 1) || (x.length === 2 && y.length === 2 && x[0] === y[1] && x[1] === y[0]);
}
/** "gmail.com" for an address at gmial.com: a likely typing mistake to point out. Null when it looks fine. */
export function likelyMeant(email) {
  const domain = email.split("@")[1] ?? "";
  return COMMON.includes(domain) || REAL.includes(domain) ? null : COMMON.find((d) => oneSlip(domain, d)) ?? null;
}

/**
 * Queues the email for the addresses a teacher picked and checked: [{ pupil, box, email }], where
 * `email` is what the page showed them. All or nothing. Run it as the person asking (asViewer),
 * with a class from contactClass(); then call sendSoon().
 */
export async function queueVerify(db, { cls, picks, actor, only = null }) {
  if (!asking.on) throw fail(404, "not_found", "Emails to parents are not switched on yet");
  if (!picks.length) throw fail(400, "nothing_picked", "Tick at least one address");
  await requirePupilData(db, cls.group_id);
  await requireWritable(db, cls.group_id);
  if (cls.parent_access === false) throw fail(403, "parent_access_off", "Your school has switched parent access off, so no emails go to parents");
  const pupils = new Map((await classContacts(db, cls)).map((p) => [p.id, p]));
  const contacts = [];
  for (const k of picks) {
    const p = pupils.get(k.pupil), at = p?.[k.box];
    if (!at || at.email !== k.email) throw fail(409, "changed", "An address has changed since you opened the page, so nothing was sent. Check the list again");
    if (cantSend(p, at)) throw fail(409, "changed", "One of these can't get an email any more, so nothing was sent. Check the list again");
    contacts.push(at.id);
  }
  // In one order and locked, so two teachers pressing at once send one email, not two.
  await db.query(`select id from parent_contact where id = any($1::uuid[]) order by id for update`, [contacts]);
  const added = (await db.query(
    `insert into parent_contact_mail (contact_id, class_id, sent_by) select c, $2, $3 from unnest($1::uuid[]) c
      where not exists (select 1 from parent_contact_mail m where m.contact_id = c and m.queued_at > now() - interval '1 minute') returning id`,
    [contacts, cls.id, actor.personId])).rows;
  await audit(db, { actorAccount: actor.accountId, actorPerson: actor.personId, capacity: actor.capacity, via: "ums", groupId: cls.group_id,
    action: "parent_email.ask", targetType: "class", targetId: cls.id, after: { school: cls.school_id, boxes: picks.map((k) => ({ pupil: k.pupil, box: k.box })) } });
  // What a press for the class (or for one pupil, `only`) left out, and why: { verified: 2, locked: 1 }.
  const skipped = {}, skip = (k) => { skipped[k] = (skipped[k] ?? 0) + 1; };
  for (const p of pupils.values()) {
    if (only && p.id !== only) continue;
    for (const box of BOXES) {
      if (p[box]) { if (!contacts.includes(p[box].id)) skip(whyNot(p, p[box]) ?? (sentToday(p[box]) ? "recent" : "unticked")); } else if (p.locked.includes(box)) skip("locked");
    }
  }
  return { queued: added.length, mails: added.map((m) => m.id), skipped };
}

/** The email itself. `needs` is what the parent will type, "username" or "code" (checkWith): named, never shown. */
export function verifyEmail({ child, school, token, needs, publicUrl = config.publicUrl, now = new Date() }) {
  const at = (what) => `${publicUrl}/parent-email/${token}/${what}`;
  const until = new Date(now.getTime() + LINK_DAYS * 86400_000).toLocaleDateString("en-GB", { timeZone: "Europe/London" }).replace(/\//g, "-");
  const links = [
    ["verified", "Verified", `${child} is my child, and this is my email address. ${needs === "code" ? `You will need ${child}'s parent code. It has 8 letters and numbers, with a dash in the middle. If you don't have it, ask ${child}'s teacher or the school office` : `You will need the username ${child} signs in with at school`}`],
    ["report", "Report an issue", `I am not ${child}'s parent or carer, or something else is wrong`],
    ["unsubscribe", "Unsubscribe from updates", "Don't send me updates"],
  ];
  const intro = `${school} gave us this email address for a parent or carer of ${child}. Is that right?`;
  const after = [`Each link opens a page with a button. Nothing happens until you press the button. The "Verified" link works until ${until}.`,
    `If you do nothing, ${school} can't send you updates here. If nobody confirms this address, we delete it ${KEEP_DAYS} days after our last email about it.`,
    `The school uses mr-salih.org for its pupils' accounts. How we use your email address:`];
  return {
    subject: `Please check your email address for ${school}`,
    text: `Hello,\n\n${intro}\n\n${links.map(([w, name, means], i) => `${i + 1}. ${name}: ${means}\n${at(w)}`).join("\n\n")}\n\n${after.join("\n\n")} ${publicUrl}/legal/privacy\n`,
    html: `<p>Hello,</p><p>${esc(intro)}</p><ol>${links.map(([w, name, means]) => `<li><p><a href="${esc(at(w))}"><strong>${esc(name)}</strong></a><br>${esc(means)}</p></li>`).join("")}</ol>${after.slice(0, 2).map((l) => `<p>${esc(l)}</p>`).join("")}<p>${esc(after[2])} <a href="${esc(publicUrl)}/legal/privacy">Privacy Statement</a></p>`,
  };
}

// What must be true for the email to go and for its "verified" link to work.
const LIVE = `s.status = 'active' and s.parent_access and p.status = 'active'
  and exists (select 1 from membership m where m.person_id = p.id and m.school_id = s.id and m.role = 'pupil' and m.status = 'active' and m.parents_blocked_at is null)`;
const STOPPED = (what) => `exists (select 1 from parent_email_stop x where x.pupil_person_id = c.pupil_person_id and x.email_fingerprint = c.email_fingerprint and x.what = '${what}')${what === "unsubscribe" ? " or exists (select 1 from parent_email_stop_all x where x.email_fingerprint = c.email_fingerprint and x.school_id = c.school_id)" : ""}`;

/** Sends what is waiting, one email to one parent at a time. Returns { sent, failed, dropped }. */
export async function sendVerifyEmails({ sendMail = send, publicUrl = config.publicUrl } = {}) {
  const out = { sent: 0, failed: 0, dropped: 0 };
  if (!asking.on || sendMail === send && !mailConfigured()) return out;
  for (;;) {
    // Claimed, with a new link, before it goes, so two UMS processes never send the same one.
    const token = randomBytes(24).toString("base64url");
    const m = (await pool.query(
      `update parent_contact_mail set tried_at = now(), attempts = attempts + 1, token_hash = $1
        where id = (select id from parent_contact_mail where sent_at is null and attempts < $2 and (tried_at is null or tried_at < now() - make_interval(mins => $3))
                     order by tried_at nulls first, queued_at limit 1 for update skip locked) returning id, contact_id`, [hash(token), MAX_TRIES, RETRY_MINUTES])).rows[0];
    if (!m) return out;
    // Looked at again now: the address, the pupil or the school may have changed since the teacher pressed the button.
    const c = (await pool.query(
      `select c.*, p.given_name, p.family_name, s.name as school_name, s.short_code as school_code, s.group_id,
              (select a.username::text from account a where a.id = p.account_id) as username from parent_contact c join person p on p.id = c.pupil_person_id join school s on s.id = c.school_id
        where c.id = $1 and c.verified_at is null and nullif(trim(p.given_name), '') is not null and ${LIVE} and not (${STOPPED("report")}) and not (${STOPPED("unsubscribe")})`, [m.contact_id])).rows[0];
    const allowed = c && await requirePupilData(pool, c.group_id).then(() => requireWritable(pool, c.group_id)).then(() => true, (e) => { if (e.status) return false; throw e; });
    if (!allowed) { await pool.query(`delete from parent_contact_mail where id = $1`, [m.id]); out.dropped++; continue; }
    let ok = false;
    try { ok = (await sendMail({ to: addressOf(c), ...verifyEmail({ child: c.given_name.trim(), school: c.school_name, token, needs: checkWith(c), publicUrl }) })) !== false; } catch (e) {
      console.error(`[parent emails] ${m.id}: not sent (${e.responseCode ?? e.code ?? "error"})`); // the message may hold the address
    }
    if (ok) await pool.query(`update parent_contact_mail set sent_at = now() where id = $1`, [m.id]);
    out[ok ? "sent" : "failed"]++;
  }
}

/** How many of these have gone by now. */
export const sentOf = async (ids) => (await pool.query(`select count(*)::int as n from parent_contact_mail where id = any($1::uuid[]) and sent_at is not null`, [ids])).rows[0].n;

let running = null;
/** Starts sending in the background, unless it is running already. */
export function sendSoon() {
  running ??= sendVerifyEmails().then((r) => { if (r.sent || r.failed || r.dropped) console.log(`[parent emails] sent ${r.sent}, not sent ${r.failed}, no longer needed ${r.dropped}`); })
    .catch((e) => console.error("[parent emails]", why(e))).finally(() => { running = null; });
  return running;
}

/** Tells the school's admins, and the teacher who sent it, that parents reported a problem: how many, no names. */
export async function tellSchoolsOfReports({ sendMail = send, publicUrl = config.publicUrl } = {}) {
  const schools = (await pool.query(
    `select s.id, s.name, count(*)::int as n, max(x.at)::text as upto, array_remove(array_agg(distinct a.email::text), null) as teachers
       from parent_email_stop x join school s on s.id = x.school_id and s.status = 'active'
       left join person p on p.id = x.tell_person_id and p.status = 'active' and exists (select 1 from membership m where m.person_id = p.id and m.school_id = s.id and m.status = 'active')
       left join account a on a.id = p.account_id and a.status = 'active'
      where x.what = 'report' and x.told_at is null group by s.id, s.name`)).rows;
  let told = 0;
  for (const s of schools) {
    let sent = false;
    for (const to of new Set([...await schoolAdminEmails(pool, s.id), ...s.teachers])) {
      sent = (await sendMail({ to, subject: `${s.n === 1 ? "A parent's email address has" : `${s.n} parents' email addresses have`} been reported at ${s.name}`,
        text: `${s.n === 1 ? "Someone who got an email" : `${s.n} people who got an email`} asking them to confirm that a pupil at ${s.name} is their child reported a problem. The address may be wrong. UMS won't write to it about that pupil again.\n\n`
          + `Find the addresses marked "Reported", and check them with the parents: ${publicUrl}/account/parent-emails\n\nThis is a service email from mr-salih.org.\n` })
        .catch((e) => { console.error("[parent emails] report:", why(e)); return false; })) || sent;
    }
    if (!sent) continue;
    await pool.query(`update parent_email_stop set told_at = now() where school_id = $1 and what = 'report' and told_at is null and at <= $2`, [s.id, s.upto]);
    told++;
  }
  return told;
}

/** Tells the school's admins, and the teacher who sent it, that an address had too many wrong answers. No names. */
export async function tellSchoolsOfWrongTries({ sendMail = send, publicUrl = config.publicUrl } = {}) {
  const rows = (await pool.query(
    `select c.id, s.id as school_id, s.name, (select array_remove(array_agg(distinct a.email::text), null) from parent_contact_mail m
              join person p on p.id = m.sent_by and p.status = 'active' join membership x on x.person_id = p.id and x.school_id = s.id and x.status = 'active'
              join account a on a.id = p.account_id and a.status = 'active' where m.contact_id = c.id) as teachers
       from parent_contact c join school s on s.id = c.school_id and s.status = 'active'
      where c.verified_at is null and c.tries_told_at is null and (select sum(m.wrong_tries) from parent_contact_mail m where m.contact_id = c.id) >= $1`, [ADDRESS_TRIES])).rows;
  let told = 0;
  for (const c of rows) {
    let sent = false;
    for (const to of new Set([...await schoolAdminEmails(pool, c.school_id), ...c.teachers ?? []])) {
      sent = (await sendMail({ to, subject: `Check a parent's email address at ${c.name}`,
        text: `Someone who got an email asking them to confirm that a pupil at ${c.name} is their child gave ${ADDRESS_TRIES} wrong answers. It may be the parent, or the address may be wrong. It can't be used until you have checked it.\n\n`
          + `Find the address marked "Too many wrong answers", and check it with the parent. If it is right, clear it, save, and type it again: ${publicUrl}/account/parent-emails\n\nThis is a service email from mr-salih.org.\n` })
        .catch((e) => { console.error("[parent emails] wrong tries:", why(e)); return false; })) || sent;
    }
    if (!sent) continue;
    await pool.query(`update parent_contact set tries_told_at = now() where id = $1`, [c.id]);
    told++;
  }
  return told;
}

/** Carries on after a restart, tries again what the mail server refused, and tells schools of reports. */
export function startVerifyEmails() {
  setTimeout(sendSoon, 30_000).unref();
  setInterval(sendSoon, RETRY_MINUTES * 60_000).unref();
  const tidy = () => deleteUnconfirmed().then((r) => { if (r.addresses || r.stops) console.log(`[parent emails] deleted ${r.addresses} unconfirmed, ${r.stops} no longer needed`); }).catch((e) => console.error("[parent emails] tidying:", why(e)));
  setTimeout(tidy, 60_000).unref();
  setInterval(tidy, 6 * 3600_000).unref();
  setInterval(() => tellSchoolsOfWrongTries().catch((e) => console.error("[parent emails] wrong tries:", why(e))), 600_000).unref();
  setInterval(() => tellSchoolsOfReports().catch((e) => console.error("[parent emails] report:", why(e))), 600_000).unref();
}

// --- the pages behind the links --------------------------------------------------------------

/** What a link belongs to, or null. `confirmable`: its question may be answered. */
export async function findLink(db, token, { lock = false } = {}) {
  if (!asking.on || !/^[\w-]{32}$/.test(String(token))) return null;
  return (await db.query(
    `select c.id, c.pupil_person_id, c.box, c.relation, c.email_sealed, c.school_id, c.email_fingerprint, c.verified_at, m.id as mail_id, m.sent_by, s.name as school_name, s.group_id,
            trim(p.given_name) as child, p.given_name, p.family_name, s.short_code as school_code, (select a.username::text from account a where a.id = p.account_id) as username, p.account_id as pupil_account_id,
            (select coalesce(k.code, k.name) from class k where k.id = m.class_id) as class_name,
            exists (select 1 from guardianship g where g.id = c.guardianship_id and g.status = 'active') as linked,
            ${STOPPED("report")} as reported, ${STOPPED("unsubscribe")} as unsubscribed,
            exists (select 1 from parent_email_stop_all x where x.email_fingerprint = c.email_fingerprint and x.school_id = c.school_id) as unsubscribed_all, (${LIVE}) as live,
            ${ADDRESS_TRIES} - (select sum(o.wrong_tries) from parent_contact_mail o where o.contact_id = c.id)::int as tries_left,
            (${LIVE}) and m.tried_at > now() - make_interval(days => ${LINK_DAYS})
              and (select sum(o.wrong_tries) from parent_contact_mail o where o.contact_id = c.id) < ${ADDRESS_TRIES} as confirmable
       from parent_contact_mail m join parent_contact c on c.id = m.contact_id join person p on p.id = c.pupil_person_id join school s on s.id = c.school_id
      where m.token_hash = $1${lock ? " for update of c, m" : ""}`, [hash(token)])).rows[0] ?? null;
}

const gone = () => fail(410, "link_gone", "This link can't be used");
const log = (db, l, action, after = {}, who = {}) => audit(db, { capacity: "parent_email_link", via: "ums", groupId: l.group_id, action, targetType: "person", targetId: l.pupil_person_id, after: { box: l.box, ...after }, ...who });

/**
 * Someone pressed a button on one of the pages. `typed` is the answer to the question for "verified",
 * `reason` belongs to "report", `all` to "unsubscribe" (all my children at this school), `undo` takes either back.
 * Returns the link as it is now, with `wrong: true` after a wrong answer, or `deleted: true`.
 */
export async function useLink(db, { token, what, typed = "", reason = null, all = false, undo = false }) {
  const l = await findLink(db, token, { lock: true });
  if (!l) throw gone();
  if (what === "verified") {
    if (l.reported || !l.live || !l.verified_at && !l.confirmable) throw gone();
    if (l.verified_at) return l;
    await requirePupilData(db, l.group_id);
    await requireWritable(db, l.group_id);
    if (!rightAnswer(l, typed)) {
      await db.query(`update parent_contact_mail set wrong_tries = wrong_tries + 1 where id = $1`, [l.mail_id]);
      await log(db, l, "parent_email.verify", { wrong: checkWith(l) }, { outcome: "refused" });
      return { ...(await findLink(db, token)), wrong: true };
    }
    await db.query(`update parent_contact set verified_at = now() where id = $1`, [l.id]);
    await log(db, l, "parent_email.verify");
  } else if (undo) {
    let n = (await db.query(`delete from parent_email_stop where pupil_person_id = $1 and email_fingerprint = $2 and what = $3`, [l.pupil_person_id, l.email_fingerprint, what])).rowCount;
    if (what === "unsubscribe") n += (await db.query(`delete from parent_email_stop_all where email_fingerprint = $1 and school_id = $2`, [l.email_fingerprint, l.school_id])).rowCount;
    if (n) await log(db, l, `parent_email.${what}`, { undone: true });
  } else {
    if (what === "report" && !Object.hasOwn(REASONS, String(reason))) throw fail(400, "pick_one", "Pick what is wrong");
    const n = (await db.query(
      `insert into parent_email_stop (pupil_person_id, email_fingerprint, what, reason, school_id, tell_person_id, box) values ($1,$2,$3,$4,$5,$6,$7) on conflict do nothing`,
      [l.pupil_person_id, l.email_fingerprint, what, what === "report" ? reason : null, l.school_id, l.sent_by, l.box])).rowCount;
    if (what === "unsubscribe" && all) await db.query(`insert into parent_email_stop_all (email_fingerprint, school_id) values ($1, $2) on conflict do nothing`, [l.email_fingerprint, l.school_id]);
    if (n || all) await log(db, l, `parent_email.${what}`, what === "report" ? { reason } : { all });
    if (what === "report") {
      // Whoever reports it may be the wrong person: no access through this address, and it is not verified any more.
      const ended = (await db.query(`update guardianship g set status = 'revoked', ended_tell_school_id = $2 from parent_contact c
        where c.id = $1 and g.id = c.guardianship_id and g.status <> 'revoked' and g.confirmed_via = 'parent_email' returning g.id`, [l.id, l.school_id])).rows[0];
      if (ended) await log(db, l, "guardianship.remove", { status: "revoked", because: "parent_email_reported", pupil: l.pupil_person_id }, { targetType: "guardianship", targetId: ended.id });
      if (reason === "wrong_person") {
        await db.query(`delete from parent_contact where id = $1`, [l.id]);
        return { ...l, reported: true, deleted: true };
      }
      await db.query(`update parent_contact set verified_at = null, guardianship_id = null where id = $1`, [l.id]);
    }
  }
  return findLink(db, token);
}

/** The account with this address, and whether its owner has confirmed it there: { account, state: none | ready | unfinished | pupil }. */
async function accountAt(db, email, kc) {
  const account = (await db.query(`select * from account where lower(email::text) = $1`, [email])).rows[0];
  if (!account) return { account: null, state: await kc.findUserByUsername(email) ? "unfinished" : "none" };
  if (await isPupilAccount(db, account.id)) return { account, state: "pupil" };
  return { account, state: account.status === "active" && account.email_verified_at ? "ready" : "unfinished" };
}

/**
 * The parent of a confirmed address gets their access: a new account with the password they chose, or the
 * account they have with this address. The address was confirmed by the email, so it isn't checked again.
 */
export async function giveAccess({ token, password, password2, responsibility, versions, ip = null }, kc = keycloak) {
  const seen = await findLink(pool, token);
  if (!seen?.verified_at || seen.reported || !seen.live) throw gone();
  if (seen.linked) return seen;
  const now = currentVersions(), email = addressOf(seen);
  if (responsibility !== "yes") throw fail(400, "form", "Tick the box to confirm you have parental responsibility for the child.");
  if (!versions || versions.terms !== now.terms || versions.privacy !== now.privacy) throw fail(400, "form", "Tick the box for the Terms and Conditions and the Privacy Statement.");
  const at = await accountAt(pool, email, kc);
  if (at.state === "pupil") throw fail(403, "form", "This address belongs to a pupil's account, so it can't be a parent's too. Ask the school to use another address.");
  if (at.state === "unfinished") throw fail(409, "form", "An account with this address was started and never finished, or is closed. Ask the school, or write to us, before you go on.");
  let sub = null;
  if (at.state === "none") {
    if (!parentsWelcome()) throw fail(403, "form", "New parent accounts are switched off for now.");
    if (String(password ?? "").length < 8) throw fail(400, "form", "Your password needs at least 8 characters.");
    if (password !== password2) throw fail(400, "form", "The two passwords are different.");
    if ([email, email.split("@")[0]].includes(password.toLowerCase())) throw fail(400, "form", "Your password can't be your email address.");
    try { sub = await kc.createUser({ username: email, email, emailVerified: true, password: { value: password } }); } catch (e) {
      if (e.code === "password_refused") throw fail(400, "form", e.message);
      throw e;
    }
  }
  try {
    return await tx(async (db) => {
      const l = await findLink(db, token, { lock: true });
      if (!l?.verified_at || l.reported || !l.live) throw gone();
      if (l.linked) throw fail(409, "form", "You already have access. Sign in to see it.");
      await requirePupilData(db, l.group_id);
      await requireWritable(db, l.group_id);
      let account = at.account;
      if (!account) {
        account = (await db.query(`insert into account (keycloak_sub, email, country_code, email_verified_at, parent_signed_up_at) values ($1,$2,$3,now(),now()) returning *`, [sub, email, installation().dataRegion])).rows[0];
        await audit(db, { actorAccount: account.id, capacity: "self", via: "ums", action: "signup.parent", targetType: "account", targetId: account.id, after: { email_verified: true, from: "parent_email" } });
      }
      if (account.id === l.pupil_account_id) throw gone();
      const made = await linkParent(db, { account, pupil: { id: l.pupil_person_id }, schoolId: l.school_id, groupId: l.group_id, relationship: l.relation, confirmedVia: "parent_email", confirmedBy: l.sent_by, versions, ip });
      await db.query(`update parent_contact set guardianship_id = $2 where id = $1`, [l.id, made.guardianship_id]);
      await log(db, l, "parent_email.link", { pupil: l.pupil_person_id, relationship: l.relation, acceptance: made.acceptance_id },
        { actorAccount: account.id, actorPerson: made.guardian_person_id, capacity: "self", targetType: "guardianship", targetId: made.guardianship_id });
      return findLink(db, token);
    });
  } catch (e) {
    if (sub) await kc.deleteUser(sub).catch(() => {});
    throw e;
  }
}

/**
 * Deletes addresses nobody confirmed (KEEP_DAYS), and "no updates about any of my children" once nothing
 * else here has its fingerprint. Returns { addresses, stops }.
 */
export async function deleteUnconfirmed({ now = new Date() } = {}) {
  if (!asking.on) return { addresses: 0, stops: 0 };
  return tx(async (db) => {
    const rows = (await db.query(
      `delete from parent_contact c using school s where s.id = c.school_id and c.verified_at is null
          and greatest(c.entered_at, (select max(m.sent_at) from parent_contact_mail m where m.contact_id = c.id)) < $1::timestamptz - make_interval(days => $2)
       returning c.pupil_person_id, c.box, s.id as school_id, s.group_id`, [now, KEEP_DAYS])).rows;
    for (const g of new Set(rows.map((r) => r.group_id))) {
      await audit(db, { capacity: "system", via: "ums", groupId: g, action: "parent_email.expire", after: { boxes: rows.filter((r) => r.group_id === g).map((r) => ({ pupil: r.pupil_person_id, box: r.box })) } });
    }
    const stops = (await db.query(`delete from parent_email_stop_all a where not exists (select 1 from parent_contact c where c.email_fingerprint = a.email_fingerprint and c.school_id = a.school_id)
      and not exists (select 1 from parent_email_stop x where x.email_fingerprint = a.email_fingerprint and x.school_id = a.school_id)`)).rowCount;
    return { addresses: rows.length, stops };
  });
}

export function parentVerifyPages({ kc = keycloak } = {}) {
  const r = express.Router();
  const WHAT = ["verified", "report", "unsubscribe", "account"];
  const show = (res, title, body, status = 200) => {
    res.set("referrer-policy", "no-referrer").set("x-robots-tag", "noindex, nofollow");
    shell(res, { title, status, noStore: true, body: `<article class="lg-doc"><h1 class="lg-h1">${esc(title)}</h1>\n${body}</article>` });
  };
  const dead = (res) => show(res, "This link can't be used", `<p>It may be too old, the school may have changed the address, or there were too many wrong tries.</p>
<p>If you want updates from the school, ask the school to send the email again. If you don't, you have nothing to do.</p>`, 410);
  const alert = (error) => (error ? `<p class="kp-alert kp-alert-error" role="alert">${esc(error)}</p>` : "");
  const form = (token, what, inside, button, kind = "kp-primary") => `<form class="kp-form" method="post" action="/parent-email/${esc(token)}/${what}">${inside}<button class="kp-btn ${kind} lg-inline-btn" type="submit">${esc(button)}</button></form>`;
  const field = (id, label, more) => `<div class="kp-field"><label class="kp-label" for="${id}">${esc(label)}</label><input class="kp-input" id="${id}" name="${id}" required ${more}></div>`;
  const wrongWords = (l) => `That isn't ${l.child}'s ${checkWith(l) === "code" ? "parent code. Check it with the school" : `username. Check it with ${l.child} or the school`}. You have ${l.tries_left === 1 ? "1 try" : `${l.tries_left} tries`} left.`;
  const undo = `<input type="hidden" name="undo" value="1">`;

  async function view(res, token, what, l, error = null) {
    if (what === "unsubscribe") {
      const all = form(token, what, `<input type="hidden" name="all" value="1">`, `Unsubscribe for all my children at ${l.school_name}`, "kp-secondary");
      return l.unsubscribed
        ? show(res, "You are unsubscribed", `<p>${l.unsubscribed_all ? `${esc(l.school_name)} won't send updates about any of your children to this address.` : `${esc(l.school_name)} won't send updates about this child to this address.`}</p>
<p class="lg-small">If you have an account here, you still get the emails it needs, such as one to set a new password.</p>${form(token, what, undo, "Turn updates back on")}${l.unsubscribed_all ? "" : all}`)
        : show(res, "Unsubscribe from updates", `<p>Press a button if you don't want updates from the school at this address.</p>${form(token, what, "", "Unsubscribe for this child")}${all}`);
    }
    if (what === "report") {
      return l.reported
        ? show(res, "Thank you for telling us", `<p>We won't send more emails about this child to this address, and ${esc(l.school_name)} will be told that something is wrong.</p>
${l.deleted ? `<p>We have deleted your address from this child's record. Please delete the email too.</p>` : form(token, what, undo, "I pressed this by mistake")}`)
        : show(res, "Report an issue", `${alert(error)}${form(token, what, `<fieldset class="pe-reasons"><legend>What is wrong?</legend>
<label class="kp-check"><input type="radio" name="reason" value="wrong_person" required><span>I am not this child's parent or carer</span></label>
<label class="kp-check"><input type="radio" name="reason" value="other" required><span>Something else is wrong</span></label></fieldset>
<p class="lg-small">We tell ${esc(l.school_name)} which of these you picked. To say more, contact the school. If you see this child's progress through this address now, that stops.</p>`, "Report")}`, error ? 400 : 200);
    }
    if (l.reported || !l.live || !l.verified_at && !l.confirmable) return dead(res);
    if (!l.verified_at) {
      const code = checkWith(l) === "code";
      return show(res, `Are you ${l.child}'s parent or carer?`, `${alert(error)}<p>${esc(l.school_name)} gave us this address for a parent or carer of <strong>${esc(l.child)}</strong>. To show that this email reached the right person, type ${code ? `${esc(l.child)}'s parent code` : `the username ${esc(l.child)} signs in with`}.</p>
${form(token, "verified", field("typed", code ? "Parent code from the school" : `${l.child}'s username`, `maxlength="40" autocomplete="off" autocapitalize="none" spellcheck="false"${code ? ` placeholder="ABCD-EFGH"` : ""}`), "Yes, this is my child")}
<p class="lg-small">${code ? `It has 8 letters and numbers, with a dash in the middle. ${esc(l.child)}'s teacher can see it and give it to you: phone the school or ask in person. For safety, it is not in the email.`
        : `It is what ${esc(l.child)} types to sign in to the school's learning apps, before the password or PIN. It may be on ${esc(l.child)}'s sign-in card. Type all of it, with any dots. It is not an email address. Don't know it? Ask ${esc(l.child)}, or phone the school.`} You can come back to this link later.</p>
<p><a href="/parent-email/${esc(token)}/report">I am not this child's parent, or something else is wrong</a></p>`, error ? 400 : 200);
    }
    const who = `<strong>${esc(l.child)}</strong>${l.class_name ? `, class ${esc(l.class_name)},` : ""} at ${esc(l.school_name)}`;
    const wrong = `<p class="lg-small"><a href="/parent-email/${esc(token)}/report">Is this the wrong child? Tell us</a></p>`;
    if (l.linked) return show(res, "You're all set", `<p>You can see how ${who} is doing. Sign in with this email address and your password, here or in the school's apps.</p><p><a class="kp-btn kp-primary lg-inline-btn" href="/account">Sign in</a></p>${wrong}`);
    const { state } = await accountAt(pool, addressOf(l), kc);
    const pw = state === "none" ? `${field("password", "Choose a password (8 characters or more)", `type="password" autocomplete="new-password" minlength="8" maxlength="200"`)}${field("password2", "Type it again", `type="password" autocomplete="new-password" maxlength="200"`)}` : `<p>You already have an account with this address, so you keep its password.</p>`;
    return show(res, "Thank you, that's confirmed", `${alert(error)}<p>${who}: ${l.unsubscribed ? "you asked not to get updates, so none will come." : "the school can now send you updates at this address."}</p>
${state === "pupil" || state === "unfinished" ? `<p>To see your child's progress online too, ask the school: this address can't be used for a parent's account as it is.</p>` : `<h2>See your child's progress online</h2>
${form(token, "account", `${pw}<label class="kp-check"><input class="kp-checkbox" type="checkbox" name="responsibility" value="yes" required><span>I have parental responsibility for this child.</span></label>${agreeBox()}`, "See my child's progress")}
<p class="lg-small">You don't have to. You can come back to this link later.</p>`}${wrong}`, error ? 400 : 200);
  }

  r.get("/parent-email/:token/:what", async (req, res, next) => {
    if (!WHAT.includes(req.params.what)) return next();
    const l = await findLink(pool, req.params.token);
    return l ? view(res, req.params.token, req.params.what, l) : dead(res);
  });
  r.post("/parent-email/:token/:what", async (req, res, next) => {
    const { token, what } = req.params, b = req.body ?? {};
    if (!WHAT.includes(what)) return next();
    try {
      if (what === "account") return await view(res, token, what, await giveAccess({ token, password: b.password, password2: b.password2, responsibility: b.responsibility, versions: parseAgree(b.agree), ip: req.ip }, kc));
      const l = await tx((db) => useLink(db, { token, what, typed: b.typed, reason: b.reason, all: b.all === "1", undo: b.undo === "1" }));
      return await view(res, token, what, l, l.wrong ? wrongWords(l) : null);
    } catch (e) {
      if (e.code === "pick_one" || e.code === "form") {
        const l = await findLink(pool, token);
        return l ? await view(res, token, what, l, e.message) : dead(res);
      }
      if (e.status === 410 || e.status === 403) return dead(res);
      throw e;
    }
  });
  return r;
}
