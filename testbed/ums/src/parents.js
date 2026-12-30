// Parents link to a child with a single-use code (GDPR rule 11, Leroy Dec 20 2026;
// docs/design/16-parents-and-records.md).
//
// The school makes a code for one pupil and hands it to the parent through the
// school's own channels (a letter, its own messaging). Parents' email addresses
// typed by the school are separate: src/parentcontacts.js. The parent signs in (or makes an adult
// account), types the code, says how they are related, ticks that they have
// parental responsibility and accepts the Terms and Privacy Statement. UMS then
// makes the parent a person in the school's group, links them to the child, and
// writes a parent acceptance record (rule 25) that can't be edited.
//
// A code works once, for UMS_PARENT_CODE_DAYS (30) days; making a new code for
// the same pupil cancels the old one. Only a hash of the code is kept. The
// school sees every link and every open code, and can remove either.
// Where the emails to parents are open, nobody can make or use a code any more (src/parentway.js).
// Pupil accounts can't link as parents, and can't pay (rule 7, isPupilAccount).
import { appOff, requireAppOn, schoolShown, staffAt } from "./appschools.js";
import express from "express";
import { createHash, randomInt } from "node:crypto";
import { config } from "./config.js";
import { asViewer, query, tx } from "./db.js";
import { send } from "./mailer.js";
import { codesGone, codesStopped } from "./parentway.js";
import { audit, ensurePerson } from "./people.js";
import { requirePupilData, requireWritable } from "./agreements.js";
import { currentVersions, recordAcceptance } from "./legal.js";
import { why } from "./why.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const hash = (code) => createHash("sha256").update(`parent-code:${code}`).digest("hex");

export const RELATIONSHIPS = ["mother", "father", "guardian", "other"];
export const CODE_DAYS = (() => {
  const n = Number(process.env.UMS_PARENT_CODE_DAYS ?? 30);
  return Number.isInteger(n) && n >= 1 && n <= 90 ? n : 30;
})();
/** Wrong codes an account may type in an hour before UMS stops checking. */
export const MAX_TRIES_PER_HOUR = 10;

// No 0/O, 1/I/L: the code is read off paper and typed by hand.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LEN = 12; // 31^12, about 59 bits

/** A new code, shown as ABCD-EFGH-JKMN. */
export function newCode() {
  let s = "";
  for (let i = 0; i < CODE_LEN; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return formatCode(s);
}
export const formatCode = (s) => s.match(/.{1,4}/g).join("-");
/** What the parent typed, as stored: capitals, no spaces or dashes. Null if it can't be a code. */
export function normalizeCode(typed) {
  const s = String(typed ?? "").toUpperCase().replace(/[\s-]/g, "");
  return s.length === CODE_LEN && [...s].every((ch) => ALPHABET.includes(ch)) ? s : null;
}

/**
 * Is this a pupil's account? Pupils can't link as parents or pay (rule 7):
 * an active pupil membership anywhere, the pupil in a home group (GDPR day 7;
 * the parent in a child's home group has group roles, the child none), or an
 * account marked self-signed-up or set up by a parent.
 */
export async function isPupilAccount(db, accountId) {
  const r = await db.query(
    `select exists (select 1 from person p join membership m on m.person_id = p.id
                     where p.account_id = $1 and m.role = 'pupil' and m.status in ('active','pending','invited','suspended'))
         or exists (select 1 from person p join "group" g on g.id = p.group_id where p.account_id = $1 and g.kind = 'home'
                     and not exists (select 1 from group_role r where r.person_id = p.id))
         or exists (select 1 from account a where a.id = $1 and (to_jsonb(a)->>'self_signed_up_at' is not null or to_jsonb(a)->>'home_parent_account_id' is not null)) as pupil`, [accountId]);
  return r.rows[0].pupil;
}

/** The pupil's school in the caller's group, if the caller may make codes for them there, with the capacity. */
async function codeAccess(db, ctx, pupilPersonId) {
  let off = false;
  const rows = (await db.query(
    `select s.id as school_id, s.group_id, s.name as school_name, s.parent_access, m.parents_blocked_at, p.status as person_status,
            short_name(p.given_name, p.family_name) as pupil_name,
            array(select cm.class_id from class_member cm join class c on c.id = cm.class_id
                   where cm.person_id = p.id and cm.role = 'pupil' and cm.status = 'active' and c.school_id = s.id) as class_ids
       from person p join membership m on m.person_id = p.id and m.role = 'pupil' and m.status = 'active'
       join school s on s.id = m.school_id and s.status = 'active' and not s.is_personal
      where p.id = $1 and p.group_id = $2`, [pupilPersonId, ctx.grp])).rows;
  for (const r of rows) {
    // A school that has the app off counts for nothing; only its own staff hear why (src/appschools.js).
    if (!await schoolShown(db, r.school_id, ctx.aud)) { off ||= await staffAt(db, ctx.sub, r.school_id); continue; }
    for (const c of ctx.caps ?? []) {
      if (c.r === "school_admin" && c.school === r.school_id) return { ...r, capacity: `school_admin:school:${r.school_id}` };
    }
    for (const c of ctx.caps ?? []) {
      if (c.r !== "teacher" || c.school !== r.school_id) continue;
      const cls = c.classes === "*" ? r.class_ids[0] : r.class_ids.find((id) => c.classes.includes(id));
      if (cls) return { ...r, capacity: `teacher:class:${cls}` };
    }
  }
  if (off) throw appOff(ctx.aud);
  return rows.length ? { forbidden: true } : null;
}

/**
 * A school admin, or a teacher of one of the pupil's classes, makes a code for
 * the pupil. Returns { code, ... }: the only time the code is shown.
 */
export async function createParentCode(db, { ctx, pupilPersonId, via = "ums" }) {
  const a = await codeAccess(db, ctx, pupilPersonId);
  if (!a) throw fail(404, "not_found", "No such pupil");
  if (a.forbidden) throw fail(403, "forbidden", "Only a school admin or the pupil's teacher can make a parent code");
  if (codesStopped()) throw codesGone({ staff: true });
  if (a.parent_access === false) throw fail(403, "parent_access_off", "This school has switched parent access off");
  if (a.parents_blocked_at) throw fail(403, "parents_blocked", "Parents are blocked for this pupil. A school admin can lift that in the school's Parents section");
  await requirePupilData(db, a.group_id);
  await requireWritable(db, a.group_id);
  await db.query(`update parent_link_code set revoked_at = now() where pupil_person_id = $1 and used_at is null and revoked_at is null`, [pupilPersonId]);
  const code = newCode();
  const row = (await db.query(
    `insert into parent_link_code (group_id, school_id, pupil_person_id, code_hash, created_by, created_capacity, expires_at)
     values ($1,$2,$3,$4,$5,$6, now() + make_interval(days => $7)) returning id, created_at, expires_at`,
    [a.group_id, a.school_id, pupilPersonId, hash(normalizeCode(code)), ctx.sub, a.capacity, CODE_DAYS])).rows[0];
  await audit(db, { actorAccount: ctx.acct, actorPerson: ctx.sub, capacity: a.capacity, via, groupId: a.group_id,
    action: "parent_code.create", targetType: "person", targetId: pupilPersonId, after: { code_id: row.id, expires_at: row.expires_at } });
  return { code, code_id: row.id, pupil_person_id: pupilPersonId, pupil_name: a.pupil_name, school_id: a.school_id,
    school_name: a.school_name, expires_at: row.expires_at, days: CODE_DAYS };
}

/** Wrong codes this account typed in the last hour. */
export async function recentFailures(db, accountId) {
  return (await db.query(
    `select count(*)::int as n from audit_log where actor_account_id = $1 and action = 'parent_code.redeem' and outcome = 'refused'
        and occurred_at > now() - interval '1 hour'`, [accountId])).rows[0].n;
}

/**
 * The parent uses a code. `versions` are the Terms and Privacy versions shown
 * on the form they ticked; they must be today's. Returns the new link.
 */
export async function redeemParentCode(db, { account, code, relationship, responsibility, versions, via = "ums", ip = null }) {
  if (codesStopped()) throw codesGone();
  if (await isPupilAccount(db, account.id)) throw fail(403, "adult_account_required", "Pupil accounts can't link to a child. Sign in with a parent's own account");
  const rel = String(relationship ?? "");
  if (!RELATIONSHIPS.includes(rel)) throw fail(400, "bad_relationship", `relationship must be one of ${RELATIONSHIPS.join(", ")}`);
  if (responsibility !== true && responsibility !== "yes") throw fail(400, "responsibility_required", "Tick the box to confirm you have parental responsibility for the child");
  const now = currentVersions();
  if (!versions || versions.terms !== now.terms || versions.privacy !== now.privacy) {
    throw fail(409, "accept_current_terms", "Accept the current Terms and Privacy Statement");
  }
  const norm = normalizeCode(code);
  const c = norm ? (await db.query(
    `select k.*, s.parent_access, s.name as school_name, s.status as school_status
       from parent_link_code k join school s on s.id = k.school_id
      where k.code_hash = $1 for update of k`, [hash(norm)])).rows[0] : null;
  if (!c || c.used_at || c.revoked_at || new Date(c.expires_at) < new Date() || c.school_status !== "active") {
    throw fail(404, "bad_code", "That code doesn't work. Check it, or ask the school for a new one");
  }
  if (c.parent_access === false) throw fail(403, "parent_access_off", "The school has switched parent access off");
  const pupil = (await db.query(
    `select p.id, p.account_id, short_name(p.given_name, p.family_name) as name from person p
       join membership m on m.person_id = p.id and m.school_id = $2 and m.role = 'pupil' and m.status = 'active' and m.parents_blocked_at is null
      where p.id = $1 and p.status = 'active'`, [c.pupil_person_id, c.school_id])).rows[0];
  if (!pupil) throw fail(404, "bad_code", "That code doesn't work. Check it, or ask the school for a new one");
  if (pupil.account_id === account.id) throw fail(403, "adult_account_required", "Pupil accounts can't link to a child. Sign in with a parent's own account");
  await requirePupilData(db, c.group_id);
  await requireWritable(db, c.group_id);

  const made = await linkParent(db, { account, pupil, schoolId: c.school_id, groupId: c.group_id, relationship: rel, confirmedVia: "school_code", confirmedBy: c.created_by, codeId: c.id, versions, via, ip });
  await db.query(`update parent_link_code set used_at = now(), used_by_account = $2, guardianship_id = $3 where id = $1`, [c.id, account.id, made.guardianship_id]);
  await audit(db, { actorAccount: account.id, actorPerson: made.guardian_person_id, capacity: "self", via, groupId: c.group_id,
    action: "parent_code.redeem", targetType: "guardianship", targetId: made.guardianship_id,
    after: { code_id: c.id, pupil: pupil.id, relationship: rel, acceptance: made.acceptance_id } });
  return { ...made, pupil_person_id: pupil.id, pupil_name: pupil.name, school_id: c.school_id, school_name: c.school_name, relationship: rel };
}

/**
 * Makes the account a parent of the pupil, with the record of what they agreed to. The caller has
 * checked who they are: with a school's code (above) or a confirmed address (src/parentverify.js).
 */
export async function linkParent(db, { account, pupil, schoolId, groupId, relationship, confirmedVia, confirmedBy = null, codeId = null, versions, via = "ums", ip = null }) {
  const known = (await db.query(`select given_name, family_name from person where account_id = $1 and given_name is not null limit 1`, [account.id])).rows[0];
  const [first, ...rest] = String(account.display_name ?? "").split(" ");
  const person = await ensurePerson(db, { accountId: account.id, groupId,
    given: known?.given_name ?? (first || null), family: known?.family_name ?? (rest.join(" ") || null) });
  if (person.status !== "active") await db.query(`update person set status = 'active', left_at = null, delete_after = null where id = $1`, [person.id]);
  const g = (await db.query(
    `insert into guardianship (guardian_person_id, pupil_person_id, relationship, status, confirmed_by, confirmed_at, confirmed_via, linked_at)
     values ($1,$2,$3,'active',$4, now(), $5, now())
     on conflict (guardian_person_id, pupil_person_id) do update
       set status = 'active', relationship = excluded.relationship, confirmed_by = excluded.confirmed_by,
           confirmed_at = now(), confirmed_via = excluded.confirmed_via, linked_at = now(), school_told_at = null
     returning id`, [person.id, pupil.id, relationship, confirmedBy, confirmedVia])).rows[0];
  const rec = (await db.query(
    `insert into parent_acceptance (account_id, guardian_person_id, pupil_person_id, group_id, school_id, guardianship_id, relationship,
                                    terms_version, privacy_version, responsibility, confirmed_via, link_code_id, via)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,true,$12,$10,$11) returning id, accepted_at`,
    [account.id, person.id, pupil.id, groupId, schoolId, g.id, relationship, versions.terms, versions.privacy, codeId, via, confirmedVia])).rows[0]; // no IP address: the permission is proved without one (Leroy, Dec 29 2026)
  await recordAcceptance(db, { accountId: account.id, versions, via, context: "parent_link", ip });
  return { guardianship_id: g.id, guardian_person_id: person.id, acceptance_id: rec.id };
}

/**
 * redeemParentCode in its own transaction, with the try limit. A wrong code is
 * logged (ids only) after the rollback, so the limit counts it.
 */
export async function redeemWithLimit(args) {
  if (codesStopped()) throw codesGone();
  if (await recentFailures({ query }, args.account.id) >= MAX_TRIES_PER_HOUR) {
    throw fail(429, "too_many_tries", "Too many wrong codes. Try again in an hour");
  }
  try {
    return await tx((db) => redeemParentCode(db, args));
  } catch (e) {
    if (e.code === "bad_code") {
      await audit({ query }, { actorAccount: args.account.id, capacity: "self", via: args.via ?? "ums", action: "parent_code.redeem",
        outcome: "refused", after: { reason: e.code } });
    }
    throw e;
  }
}

/**
 * Emails each school's admins about parent links they haven't been told of (school data agreement
 * 14.3, design rule 11): one email per school with how many and a link to the list, no names. If no
 * email could be sent, the links stay due and the next run tries again. Returns how many schools were told.
 */
export async function tellSchoolsOfLinks({ tx: run = tx, sendMail = send, publicUrl = config.publicUrl } = {}) {
  const schools = await run(async (db) => (await db.query(
    `select s.id, s.name, array_agg(distinct g.id) as links from guardianship g
       join school s on s.id = (case g.confirmed_via
         when 'school_code' then (select k.school_id from parent_link_code k where k.guardianship_id = g.id and k.used_at = g.linked_at limit 1)
         when 'parent_email' then (select c.school_id from parent_contact c where c.guardianship_id = g.id limit 1) end)
      where g.school_told_at is null and g.status = 'active' and s.status = 'active'
      group by s.id, s.name`)).rows);
  let told = 0;
  for (const s of schools) {
    const admins = await run((db) => schoolAdminEmails(db, s.id));
    const n = s.links.length;
    let sent = false;
    for (const to of admins) {
      sent = (await sendMail({ to, subject: `${n === 1 ? "A parent has" : `${n} parents have`} linked to ${n === 1 ? "a pupil" : "pupils"} at ${s.name}`,
        text: `${n === 1 ? "A parent or carer has linked to a pupil" : `${n} parents or carers have linked to pupils`} at ${s.name}, with a code or an email from the school. A linked parent can see their child's progress.\n\n`
          + `Check who is linked, and remove any link that is wrong: ${publicUrl}/school/${s.id}?section=parents\n\n`
          + `This is a service email to the school's admins on mr-salih.org.\n` })
        .catch((e) => { console.error("[parents] email:", why(e)); return false; })) || sent;
    }
    if (!sent) continue;
    await run((db) => db.query(`update guardianship set school_told_at = now() where id = any($1)`, [s.links]));
    told++;
  }
  return told;
}

/**
 * Emails each school's admins about parent links that ended because the parent's address was changed,
 * cleared or reported as wrong (src/parentcontacts.js, src/parentverify.js): one email per school and admin with how many,
 * no names. Not sent: still due, so the next run tries again. Returns how many schools were told.
 */
export async function tellSchoolsOfEndedLinks({ tx: run = tx, sendMail = send, publicUrl = config.publicUrl } = {}) {
  const schools = await run(async (db) => (await db.query(
    `select s.id, s.name, array_agg(g.id) as links from guardianship g join school s on s.id = g.ended_tell_school_id
      where s.status = 'active' group by s.id, s.name`)).rows);
  let told = 0;
  for (const s of schools) {
    const n = s.links.length;
    let sent = false;
    for (const to of await run((db) => schoolAdminEmails(db, s.id))) {
      sent = (await sendMail({ to, subject: `${n === 1 ? "A parent's access has" : `${n} parents' access has`} ended at ${s.name}`,
        text: `The email address of ${n === 1 ? "a parent" : `${n} parents`} who could see a child's progress at ${s.name} was changed, cleared or reported as wrong. That access ended at once.\n\n`
          + `If an address was wrong, check that the same person is not linked to a brother or sister too: ${publicUrl}/school/${s.id}?section=parents\n\n`
          + `A parent with a new address has to confirm it before they get access again.\n\n`
          + `This is a service email to the school's admins on mr-salih.org.\n` })
        .catch((e) => { console.error("[parents] email:", why(e)); return false; })) || sent;
    }
    if (!sent) continue;
    await run((db) => db.query(`update guardianship set ended_tell_school_id = null where id = any($1)`, [s.links]));
    told++;
  }
  return told;
}

/** The addresses of a school's admins, to write to one at a time. */
export async function schoolAdminEmails(db, schoolId) {
  return (await db.query(
    `select distinct a.email::text as email from membership m join person p on p.id = m.person_id join account a on a.id = p.account_id
      where m.school_id = $1 and m.role = 'school_admin' and m.status = 'active' and p.status = 'active' and a.status = 'active' and a.email is not null`, [schoolId])).rows.map((r) => r.email);
}

/** Tells schools about new and ended parent links every 10 minutes, so many links at once make one email. */
export function startParentLinkEmails() {
  setInterval(async () => {
    for (const tell of [tellSchoolsOfLinks, tellSchoolsOfEndedLinks]) await tell().catch((e) => console.error("[parents] telling schools:", why(e)));
  }, 600_000).unref();
}

/** The parents linked to the school's pupils, and the open codes. Names as first name + initial. */
export async function schoolParentLinks(db, schoolId) {
  const links = (await db.query(
    `select g.id, g.pupil_person_id, short_name(pp.given_name, pp.family_name) as pupil_name,
            g.guardian_person_id, short_name(gp.given_name, gp.family_name) as parent_name,
            g.relationship, g.status, coalesce(g.linked_at, g.confirmed_at) as linked_at, g.confirmed_via
       from guardianship g join person pp on pp.id = g.pupil_person_id join person gp on gp.id = g.guardian_person_id
      where g.status <> 'revoked' and exists (select 1 from membership m where m.person_id = pp.id and m.school_id = $1 and m.role = 'pupil' and m.status = 'active')
      order by pp.given_name, pp.family_name, gp.given_name`, [schoolId])).rows;
  const codes = codesStopped() ? [] : (await db.query(
    `select k.id, k.pupil_person_id, short_name(p.given_name, p.family_name) as pupil_name, k.created_at, k.expires_at
       from parent_link_code k join person p on p.id = k.pupil_person_id
      where k.school_id = $1 and k.used_at is null and k.revoked_at is null and k.expires_at > now()
      order by k.created_at desc`, [schoolId])).rows;
  const blocked = (await db.query(
    `select p.id, short_name(p.given_name, p.family_name) as name, m.pupil_code, m.parents_blocked_at, m.parent_boxes_locked as locked from membership m join person p on p.id = m.person_id
      where m.school_id = $1 and m.role = 'pupil' and m.status = 'active' and (m.parents_blocked_at is not null or m.parent_boxes_locked <> '{}') order by p.given_name, p.family_name`, [schoolId])).rows;
  return { links, codes, blocked };
}

/** Pupils at the school whose name or pupil ID matches q (for the school admin's text filter). */
export async function findPupils(db, schoolId, q, limit = 50) {
  const s = String(q ?? "").trim().slice(0, 60);
  if (!s) return [];
  return (await db.query(
    `select p.id, short_name(p.given_name, p.family_name) as name, m.pupil_code, m.parents_blocked_at, m.parent_boxes_locked as locked,
            (select string_agg(coalesce(c.code, c.name), ', ' order by c.code) from class_member cm join class c on c.id = cm.class_id
              where cm.person_id = p.id and cm.role = 'pupil' and cm.status = 'active' and c.status = 'active') as classes
       from person p join membership m on m.person_id = p.id and m.school_id = $1 and m.role = 'pupil' and m.status = 'active'
      where p.status = 'active' and (p.given_name ilike $2 or p.family_name ilike $2 or (p.given_name || ' ' || coalesce(p.family_name, '')) ilike $2 or m.pupil_code ilike $2)
      order by p.given_name, p.family_name limit $3`, [schoolId, `%${s.replace(/[\\%_]/g, (x) => `\\${x}`)}%`, limit])).rows;
}

/** The school removes a parent's link. The parent's acceptance record ends with it (migration 032). */
export async function removeParentLink(db, { schoolId, guardianshipId, actor }) {
  const g = (await db.query(
    `select g.id, g.status, g.pupil_person_id, p.group_id from guardianship g join person p on p.id = g.pupil_person_id
      where g.id = $1 and exists (select 1 from membership m where m.person_id = g.pupil_person_id and m.school_id = $2 and m.role = 'pupil')
      for update of g`, [guardianshipId, schoolId])).rows[0];
  if (!g) throw fail(404, "not_found", "No such parent link");
  if (g.status !== "revoked") await db.query(`update guardianship set status = 'revoked' where id = $1`, [g.id]);
  // Linked through an address: it has to be confirmed again, and the old email's links stop working.
  await db.query(`delete from parent_contact_mail where contact_id in (select id from parent_contact where guardianship_id = $1)`, [g.id]);
  await db.query(`update parent_contact set verified_at = null, guardianship_id = null where guardianship_id = $1`, [g.id]);
  await audit(db, { actorAccount: actor.accountId ?? null, actorPerson: actor.personId ?? null, capacity: actor.capacity ?? null, via: actor.via,
    groupId: g.group_id, action: "guardianship.remove", targetType: "guardianship", targetId: g.id, before: { status: g.status }, after: { status: "revoked" } });
  return { guardianship_id: g.id, status: "revoked" };
}

/**
 * A school admin locks one of a pupil's two address boxes, for when only one parent is barred, or opens
 * it again. Locking deletes the address there and ends the link made through it. A link that parent made
 * with a code is not known by box: the admin removes it in the list.
 */
export async function lockParentBox(db, { schoolId, pupilPersonId, box, locked, actor }) {
  if (!["mother", "father"].includes(box)) throw fail(400, "bad_request", "No such box");
  const m = (await db.query(
    `update membership m set parent_boxes_locked = case when $4 then array_append(array_remove(m.parent_boxes_locked, $3::text), $3::text) else array_remove(m.parent_boxes_locked, $3::text) end from person p
      where m.person_id = $1 and m.school_id = $2 and m.role = 'pupil' and m.status = 'active' and p.id = m.person_id returning p.group_id`, [pupilPersonId, schoolId, box, locked])).rows[0];
  if (!m) throw fail(404, "not_found", "No such pupil");
  const by = { actorAccount: actor.accountId, actorPerson: actor.personId, capacity: actor.capacity, via: actor.via, groupId: m.group_id };
  if (locked) {
    const c = (await db.query(`delete from parent_contact where pupil_person_id = $1 and box = $2 returning guardianship_id`, [pupilPersonId, box])).rows[0];
    const g = c?.guardianship_id && (await db.query(`update guardianship set status = 'revoked' where id = $1 and status <> 'revoked' and confirmed_via = 'parent_email' returning id`, [c.guardianship_id])).rows[0];
    if (g) await audit(db, { ...by, action: "guardianship.remove", targetType: "guardianship", targetId: g.id, before: { status: "active" }, after: { status: "revoked", because: "parent_box_locked", pupil: pupilPersonId, box } });
  }
  await audit(db, { ...by, action: locked ? "parent_box.lock" : "parent_box.unlock", targetType: "person", targetId: pupilPersonId, after: { school: schoolId, box } });
}

/** A school admin keeps parents away from one pupil, or lets them back. Links stay as they are. */
export async function blockParents(db, { schoolId, pupilPersonId, blocked, actor }) {
  const m = (await db.query(
    `update membership m set parents_blocked_at = case when $3 then coalesce(m.parents_blocked_at, now()) end from person p
      where m.person_id = $1 and m.school_id = $2 and m.role = 'pupil' and m.status = 'active' and p.id = m.person_id returning p.group_id`, [pupilPersonId, schoolId, blocked])).rows[0];
  if (!m) throw fail(404, "not_found", "No such pupil");
  await audit(db, { actorAccount: actor.accountId, actorPerson: actor.personId, capacity: actor.capacity, via: actor.via, groupId: m.group_id,
    action: blocked ? "parents.block" : "parents.unblock", targetType: "person", targetId: pupilPersonId, after: { school: schoolId } });
}

/** The school cancels a code nobody has used yet. */
export async function cancelParentCode(db, { schoolId, codeId, actor }) {
  const k = (await db.query(`update parent_link_code set revoked_at = now() where id = $1 and school_id = $2 and used_at is null and revoked_at is null
                              returning id, group_id, pupil_person_id`, [codeId, schoolId])).rows[0];
  if (!k) throw fail(404, "not_found", "No such open code");
  await audit(db, { actorAccount: actor.accountId ?? null, actorPerson: actor.personId ?? null, capacity: actor.capacity ?? null, via: actor.via,
    groupId: k.group_id, action: "parent_code.cancel", targetType: "person", targetId: k.pupil_person_id, after: { code_id: k.id } });
  return { code_id: k.id, cancelled: true };
}

/** The children this account is linked to, at every school. */
export async function myChildren(db, accountId) {
  return (await db.query(
    `select g.id as guardianship_id, short_name(pp.given_name, pp.family_name) as name, g.relationship, coalesce(g.linked_at, g.confirmed_at) as linked_at,
            (select hg.id from "group" hg where hg.id = pp.group_id and hg.kind = 'home') as home_group_id,
            (select string_agg(s.name, ', ') from membership m join school s on s.id = m.school_id
              where m.person_id = pp.id and m.role = 'pupil' and m.status = 'active') as schools
       from person gp join guardianship g on g.guardian_person_id = gp.id and g.status = 'active'
       join person pp on pp.id = g.pupil_person_id and pp.status = 'active'
      where gp.account_id = $1 order by pp.given_name`, [accountId])).rows;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The API for apps (docs/design/03-api.md). */
export function parentRoutes({ keycloakAuth, contextAuth, schoolAccess }) {
  const r = express.Router();
  /** The school and what the caller is there; refused while the school has the app off. */
  const access = async (req) => {
    const at = await schoolAccess({ query }, req.ctx, req.params.id);
    await requireAppOn({ query }, { ctx: req.ctx, schoolId: at.school.id, capacity: at.capacity });
    return at;
  };

  // Staff make a code for one pupil (context token: school admin, or the pupil's teacher).
  r.post("/v1/persons/:id/parent-code", contextAuth, async (req, res) => {
    if (!UUID.test(req.params.id)) throw fail(404, "not_found", "No such pupil");
    const out = await asViewer(req.ctx.sub, (db) => createParentCode(db, { ctx: req.ctx, pupilPersonId: req.params.id, via: req.ctx.aud }));
    res.status(201).json(out);
  });

  // The school's links and open codes (school admins).
  r.get("/v1/schools/:id/parent-links", contextAuth, async (req, res) => {
    const { school, role } = await access(req);
    if (role !== "admin") throw fail(403, "forbidden", "Only a school admin can see parent links");
    const { links, codes } = await schoolParentLinks({ query }, school.id);
    res.json({ school_id: school.id, links, codes });
  });

  r.delete("/v1/schools/:id/parent-links/:gid", contextAuth, async (req, res) => {
    const { school, role, capacity } = await access(req);
    if (role !== "admin") throw fail(403, "forbidden", "Only a school admin can remove parent links");
    if (!UUID.test(req.params.gid)) throw fail(404, "not_found", "No such parent link");
    res.json(await tx((db) => removeParentLink(db, { schoolId: school.id, guardianshipId: req.params.gid,
      actor: { accountId: req.ctx.acct, personId: req.ctx.sub, capacity, via: req.ctx.aud } })));
  });

  r.delete("/v1/schools/:id/parent-codes/:cid", contextAuth, async (req, res) => {
    const { school, role, capacity } = await access(req);
    if (role !== "admin") throw fail(403, "forbidden", "Only a school admin can cancel parent codes");
    if (!UUID.test(req.params.cid)) throw fail(404, "not_found", "No such open code");
    res.json(await asViewer(req.ctx.sub, (db) => cancelParentCode(db, { schoolId: school.id, codeId: req.params.cid,
      actor: { accountId: req.ctx.acct, personId: req.ctx.sub, capacity, via: req.ctx.aud } })));
  });

  // A parent signed in to an app uses a code (Keycloak token).
  r.post("/v1/me/parent-links", keycloakAuth, async (req, res) => {
    const b = req.body ?? {};
    const out = await redeemWithLimit({ account: req.account, code: b.code, relationship: b.relationship,
      responsibility: b.responsibility, versions: b.accepted ?? null, via: req.app_code ?? "app", ip: req.ip });
    res.status(201).json(out);
  });

  r.get("/v1/me/parent-links", keycloakAuth, async (req, res) => {
    res.json({ children: await myChildren({ query }, req.account.id), terms: currentVersions() });
  });
  return r;
}

export const _test = { hash, ALPHABET };
