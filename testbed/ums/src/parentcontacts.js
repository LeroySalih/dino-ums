// Parents' email addresses, typed by the school (Leroy, Dec 30 2026; docs/design/24-parent-emails.md).
//
// A teacher picks a class and gets its pupils, each with two boxes: the mother's address and the
// father's. An address belongs to the pupil, so every class they are in shows the same one. It
// starts as not verified, and changing it makes it not verified again.
//
// Changing or clearing an address also ends, at once, the parent link made through it: the old
// address was usually wrong, and the wrong person would go on seeing the child. The teacher is
// warned first (`end_access` below). A link made with a code stays. ENDS_ACCESS is the switch: the
// rule is not Leroy's decision yet (Dec 30 2026).
//
// The address is sealed in the database (src/fieldcrypt.js) and never written to a log.
// Who may see and change them: a school admin, for every class at the school; a teacher, for the
// classes they teach. The database checks the same (migration 066), because everything here that
// a person asks for runs as that person (asViewer).
import { requirePupilData, requireWritable } from "./agreements.js";
import { capacityForClass, capsFor } from "./caps.js";
import { fingerprints, needsReseal, open, seal } from "./fieldcrypt.js";
import { audit } from "./people.js";
import { EMAIL, normaliseLogin } from "./signup.js";
import { why } from "./why.js";

const fail = (status, code, message, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Does changing or clearing an address end the link made through it? */
export const ENDS_ACCESS = true;
/** The two boxes. Each starts with its own name, and the school can call it any of RELATIONSHIPS. */
export const BOXES = ["mother", "father"];
export const RELATIONS = ["mother", "father", "guardian", "other"];
const where = (pupilId, box) => ({ personId: pupilId, field: `parent_email:${box}` });
/** The address in a parent_contact row. */
export const addressOf = (r) => open(r.email_sealed, where(r.pupil_person_id, r.box));
const fingerprint = (email) => fingerprints(email, "parent-email")[0];

/** The capacity in which someone may type parents' addresses for a class, or null. */
function capacityFor(caps, cls) {
  return capacityForClass(caps, cls) ?? caps.find((c) => c.r === "group_owner" || c.r === "group_admin")?.r ?? null;
}

/** The classes this account may type parents' addresses for, with who they are there. */
export async function contactClasses(db, accountId) {
  const people = (await db.query(`select id, group_id from person where account_id = $1 and status = 'active'`, [accountId])).rows;
  const out = [];
  for (const p of people) {
    const caps = await capsFor(db, p.id);
    if (!caps.some((c) => ["teacher", "school_admin", "group_owner", "group_admin"].includes(c.r))) continue;
    const rows = (await db.query(
      `select c.id, c.code, c.name, c.subject, c.year_group, c.school_id, c.group_id, s.name as school_name, s.parent_access,
              (select count(*) from class_member cm join person pp on pp.id = cm.person_id and pp.status = 'active'
                 join membership m on m.person_id = pp.id and m.school_id = c.school_id and m.role = 'pupil' and m.status = 'active'
                where cm.class_id = c.id and cm.role = 'pupil' and cm.status = 'active')::int as pupils
         from class c join school s on s.id = c.school_id and s.status = 'active' and not s.is_personal
        where c.group_id = $1 and c.status = 'active' order by s.name, coalesce(c.code, c.name), c.name`, [p.group_id])).rows;
    for (const c of rows) {
      const capacity = capacityFor(caps, c);
      if (capacity) out.push({ ...c, personId: p.id, capacity });
    }
  }
  return out;
}

/** One of those classes, or "not found". */
export async function contactClass(db, accountId, classId) {
  const c = UUID.test(String(classId)) ? (await contactClasses(db, accountId)).find((x) => x.id === String(classId).toLowerCase()) : null;
  if (!c) throw fail(404, "not_found", "That is not one of your classes");
  return c;
}

const PUPILS = `class_member cm join person p on p.id = cm.person_id and p.status = 'active'
  join membership m on m.person_id = p.id and m.school_id = $2 and m.role = 'pupil' and m.status = 'active'
  where cm.class_id = $1 and cm.role = 'pupil' and cm.status = 'active'`;

/**
 * { pupilId: { mother: { id, email, verified_at, linked, … }, father: … } } for these pupils. `linked`: a
 * parent has access through it. `reported` (why) and `unsubscribed`: what the person there asked.
 * `emails` sent, `emails_today` in the last 24 hours, `last_sent_at`, `waiting` to go, `failed`: the emails that ask them to confirm it.
 */
async function contactsOf(db, pupilIds) {
  const rows = (await db.query(`select c.id, c.pupil_person_id, c.box, c.relation, c.entered_at, c.email_sealed, c.verified_at, c.guardianship_id, parent_contact_linked(c.id) as linked, m.*,
            (select x.reason from parent_email_stop x where x.pupil_person_id = c.pupil_person_id and x.email_fingerprint = c.email_fingerprint and x.what = 'report') as reported,
            exists (select 1 from parent_email_stop x where x.pupil_person_id = c.pupil_person_id and x.email_fingerprint = c.email_fingerprint and x.what = 'unsubscribe')
              or exists (select 1 from parent_email_stop_all x where x.email_fingerprint = c.email_fingerprint and x.school_id = c.school_id) as unsubscribed
       from parent_contact c cross join lateral (
         select count(sent_at)::int as emails, (count(*) filter (where sent_at > now() - interval '1 day'))::int as emails_today, coalesce(sum(wrong_tries), 0)::int as tries, max(sent_at) as last_sent_at, coalesce(bool_or(sent_at is null and attempts < 5), false) as waiting,
                coalesce(bool_or(sent_at is null and attempts >= 5), false) as failed from parent_contact_mail where contact_id = c.id) m
      where c.pupil_person_id = any($1::uuid[])`, [pupilIds])).rows;
  const out = new Map(pupilIds.map((id) => [id, {}]));
  for (const r of rows) out.get(r.pupil_person_id)[r.box] =
    { id: r.id, relation: r.relation, entered_at: r.entered_at, tries: r.tries, email: addressOf(r), verified_at: r.verified_at, guardianship_id: r.guardianship_id, linked: r.linked,
      reported: r.reported, unsubscribed: r.unsubscribed, emails: r.emails, emails_today: r.emails_today, last_sent_at: r.last_sent_at, waiting: r.waiting, failed: r.failed };
  // An address reported as the wrong person's is deleted. The empty box says so until a new one is typed.
  const gone = (await db.query(`select pupil_person_id, box, max(at) as at from parent_email_stop where pupil_person_id = any($1::uuid[]) and reason = 'wrong_person' group by 1, 2`, [pupilIds])).rows;
  for (const g of gone) { const p = out.get(g.pupil_person_id); if (!p[g.box]) (p.gone ??= {})[g.box] = g.at; }
  return out;
}

/** The class's pupils with their parents' addresses. Run it as the person asking (asViewer). */
export async function classContacts(db, cls) {
  const pupils = (await db.query(
    `select p.id, (select s.short_code from school s where s.id = $2) as school_code, nullif(trim(p.given_name), '') as given_name, case when coalesce(p.given_name, p.family_name) is not null then short_name(p.given_name, p.family_name) end as name,
            m.pupil_code, m.parents_blocked_at is not null as blocked, m.parent_boxes_locked as locked, nullif(trim(p.family_name), '') as family_name, (select a.username::text from account a where a.id = p.account_id) as username
       from ${PUPILS} order by p.given_name, p.family_name, m.pupil_code, p.id`, [cls.id, cls.school_id])).rows;
  const contacts = await contactsOf(db, pupils.map((p) => p.id));
  return pupils.map((p) => ({ ...p, ...contacts.get(p.id) }));
}

/**
 * Saves what was typed for a class. `entries` is [{ pupil, box, value, was, relation }], where `was` is the
 * address the page showed when it was opened: a box nobody touched is left alone, so an old page
 * can't undo what a colleague typed since. All or nothing: with a problem in any box nothing is
 * saved, and the error's `boxes` says what is wrong in each ("<pupil>:<box>" to { message, now }).
 *
 * When a change would end a parent's access, nothing is saved either until `endAccess` (a list of
 * "<pupil>:<box>") names each of those boxes: the error is `end_access`, with the boxes in `ends`.
 * An address that only moves to the pupil's other box is the same address, so it stays verified
 * and its link stays. Run it as the person asking (asViewer).
 */
export async function saveContacts(db, { cls, entries, actor, endAccess = [] }) {
  const typed = entries.map((e) => ({ ...e, value: normaliseLogin(e.value), was: normaliseLogin(e.was) })).filter((e) => e.value !== e.was);
  // Only "Guardian" instead of "Mother": nothing about the address changes.
  let renamed = 0;
  for (const e of entries.filter((x) => RELATIONS.includes(x.relation) && UUID.test(x.pupil) && BOXES.includes(x.box) && !typed.some((t) => t.pupil === x.pupil && t.box === x.box))) {
    renamed += (await db.query(`update parent_contact set relation = $3 where pupil_person_id = $1 and box = $2 and relation <> $3 and exists (select 1 from ${PUPILS.replace("$1", "$4").replace("$2", "$5")} and p.id = parent_contact.pupil_person_id)`, [e.pupil, e.box, e.relation, cls.id, cls.school_id])).rowCount;
  }
  if (!typed.length) return { saved: renamed };
  await requirePupilData(db, cls.group_id);
  await requireWritable(db, cls.group_id);
  if (cls.parent_access === false && typed.some((e) => e.value)) throw fail(403, "parent_access_off", "Your school has switched parent access off, so you can clear addresses but not add them");
  const ids = [...new Set(typed.map((e) => e.pupil))];
  if (!ids.every((id) => UUID.test(id)) || !typed.every((e) => BOXES.includes(e.box))) throw fail(400, "bad_request", "This form is out of date. Reload the page and try again");
  // In one order, so two people saving the same pupils wait for each other instead of clashing.
  const here = (await db.query(`select p.id from ${PUPILS} and p.id = any($3::uuid[]) order by p.id for update of p`, [cls.id, cls.school_id, ids])).rowCount;
  if (here !== ids.length) throw fail(409, "pupil_left", "A pupil has left this class since you opened the page. Nothing was saved. Reload the page and try again");

  const locks = new Map((await db.query(`select person_id, parent_boxes_locked from membership where school_id = $1 and person_id = any($2::uuid[]) and role = 'pupil' and status = 'active'`, [cls.school_id, ids])).rows.map((r) => [r.person_id, r.parent_boxes_locked]));
  const now = await contactsOf(db, ids);
  const boxes = {}, after = new Map(ids.map((id) => [id, Object.fromEntries(BOXES.map((b) => [b, now.get(id)[b]?.email ?? ""]))]));
  const changes = [];
  for (const e of typed) {
    const have = now.get(e.pupil)[e.box]?.email ?? "", at = `${e.pupil}:${e.box}`;
    if (e.value === have) continue;
    if (have !== e.was) boxes[at] = { message: have ? `Someone changed this to ${have} since you opened the page. Save again to use yours.` : "Someone cleared this since you opened the page. Save again to use yours.", now: have };
    else if (e.value && (!EMAIL.test(e.value) || /[,;:<>()[\]"\\]/.test(e.value) || e.value.length > 254)) boxes[at] = { message: "This doesn't look like an email address." };
    else if (e.value && locks.get(e.pupil)?.includes(e.box)) boxes[at] = { message: "A school admin has locked this box." };
    after.get(e.pupil)[e.box] = e.value;
    changes.push({ ...e, had: now.get(e.pupil)[e.box] ?? null });
  }
  for (const c of changes) {
    const a = after.get(c.pupil);
    if (c.value && a.mother === a.father) boxes[`${c.pupil}:${c.box}`] ??= { message: "This is the same address as in the other box. Type it once." };
  }
  if (Object.keys(boxes).length) throw fail(400, "check_boxes", "Nothing was saved. Look at the boxes marked below.", { boxes });
  if (!changes.length) return { saved: 0 };

  // What the parent did with an address goes with it when it moves to the pupil's other box.
  for (const c of changes) {
    c.moved = c.value ? BOXES.map((b) => now.get(c.pupil)[b]).find((x) => x?.email === c.value) ?? null : null;
    c.ends = ENDS_ACCESS && Boolean(c.had?.linked) && !BOXES.some((b) => after.get(c.pupil)[b] === c.had.email);
  }
  const ends = changes.filter((c) => c.ends).map((c) => `${c.pupil}:${c.box}`);
  if (!ends.every((k) => endAccess.includes(k))) throw fail(409, "end_access", "Not saved yet. This ends a parent's access.", { ends });
  const ended = [];
  for (const c of changes.filter((x) => x.ends)) {
    const id = (await db.query(`select end_parent_contact_link($1, $2) as id`, [c.had.id, actor.personId])).rows[0].id;
    if (id) ended.push({ id, pupil: c.pupil, box: c.box });
  }

  // The emails sent to an address, and so their links, go with it to the other box, or stop working.
  const mails = new Map();
  for (const c of changes) if (c.moved) mails.set(c, (await db.query(`select id from parent_contact_mail where contact_id = $1`, [c.moved.id])).rows.map((r) => r.id));
  const kept = [...mails.values()].flat();
  await db.query(`delete from parent_contact_mail where contact_id = any($1::uuid[]) and id <> all($2::uuid[])`, [changes.filter((c) => c.had).map((c) => c.had.id), kept]);
  for (const c of changes.filter((x) => x.value)) {
    const { id } = (await db.query(
      `insert into parent_contact (pupil_person_id, box, school_id, email_sealed, email_fingerprint, entered_by, verified_at, guardianship_id, relation) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       on conflict (pupil_person_id, box) do update set school_id = excluded.school_id, email_sealed = excluded.email_sealed,
         email_fingerprint = excluded.email_fingerprint, entered_by = excluded.entered_by, entered_at = now(),
         verified_at = excluded.verified_at, guardianship_id = excluded.guardianship_id, relation = excluded.relation returning id`,
      [c.pupil, c.box, cls.school_id, seal(c.value, where(c.pupil, c.box)), fingerprint(c.value), actor.personId, c.moved?.verified_at ?? null, c.moved?.guardianship_id ?? null, RELATIONS.includes(c.relation) ? c.relation : c.box])).rows[0];
    if (c.moved) await db.query(`update parent_contact_mail set contact_id = $1 where id = any($2::uuid[])`, [id, mails.get(c)]);
  }
  for (const c of changes.filter((x) => !x.value)) await db.query(`delete from parent_contact where pupil_person_id = $1 and box = $2`, [c.pupil, c.box]);
  // Which pupils and boxes, never an address.
  const by = { actorAccount: actor.accountId, actorPerson: actor.personId, capacity: actor.capacity, via: "ums", groupId: cls.group_id };
  await audit(db, { ...by, action: "parent_email.save", targetType: "class", targetId: cls.id,
    after: { school: cls.school_id, boxes: changes.map((c) => ({ pupil: c.pupil, box: c.box, did: !c.value ? "cleared" : c.moved ? "moved" : c.had ? "changed" : "added" })) } });
  for (const e of ended) {
    await audit(db, { ...by, action: "guardianship.remove", targetType: "guardianship", targetId: e.id,
      before: { status: "active" }, after: { status: "revoked", because: "parent_email_changed", pupil: e.pupil, box: e.box } });
  }
  return { saved: changes.length, ended: ended.length };
}

/** Addresses matching `only` (SQL on pc), opened, for the school's export. */
export async function exportContacts(db, only, params) {
  return (await db.query(`select pc.*, array(select x.what from parent_email_stop x where x.pupil_person_id = pc.pupil_person_id and x.email_fingerprint = pc.email_fingerprint) as asked
       from parent_contact pc where ${only} order by pc.pupil_person_id, pc.box desc`, params)).rows
    .map((r) => ({ pupil_person_id: r.pupil_person_id, parent: r.relation, email: addressOf(r), typed_at: r.entered_at, verified_at: r.verified_at,
      unsubscribed: r.asked.includes("unsubscribe"), reported: r.asked.includes("report") }));
}

/**
 * After a new key is put first in UMS_FIELD_KEYS: seals every address again with it and makes its
 * fingerprint again. Runs when UMS starts. Until it has finished, both keys must be set. Returns
 * how many it did; one it can't open is left as it is and counted in the log.
 */
export async function resealContacts({ tx }) {
  let done = 0, stuck = 0;
  const rows = await tx(async (db) => (await db.query(`select id, email_sealed from parent_contact`)).rows);
  for (const { id } of rows.filter((r) => needsReseal(r.email_sealed))) {
    try {
      done += await tx(async (db) => {
        const r = (await db.query(`select * from parent_contact where id = $1 for update`, [id])).rows[0];
        if (!r || !needsReseal(r.email_sealed)) return 0;
        const at = where(r.pupil_person_id, r.box), email = open(r.email_sealed, at);
        await db.query(`update parent_contact set email_sealed = $2, email_fingerprint = $3 where id = $1`, [id, seal(email, at), fingerprint(email)]);
        // A parent's "unsubscribe" or "report" stays with the address. One for an address the school has
        // cleared can't be made again: it only counts while the old key is still set.
        await db.query(`insert into parent_email_stop_all (email_fingerprint, school_id, at) select $2, school_id, at from parent_email_stop_all where email_fingerprint = $1 on conflict do nothing`, [r.email_fingerprint, fingerprint(email)]);
        await db.query(`update parent_email_stop set email_fingerprint = $3 where pupil_person_id = $1 and email_fingerprint = $2`, [r.pupil_person_id, r.email_fingerprint, fingerprint(email)]);
        return 1;
      });
    } catch (e) { if (!stuck++) console.error("[parent emails] new key:", why(e)); }
  }
  if (done || stuck) console.log(`[parent emails] sealed ${done} again with the newest key${stuck ? `, ${stuck} could not be opened` : ""}`);
  return done;
}
