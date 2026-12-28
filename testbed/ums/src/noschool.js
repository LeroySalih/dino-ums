// Classes run by a teacher without a school (Leroy, Dec 27 2026; company design
// rule 25; docs/design/22-teacher-without-a-school.md).
//
// A teacher signs up in their own name (/signup/class), accepts a short data
// agreement and makes a class of 1 to 40 pupils on UMS's own page
// (/account/classes, src/noschoolpages.js). UMS makes one account per pupil: a
// made-up name from a fixed list (src/madeupnames.js) and a PIN. The pupil signs
// in with the class code, the made-up name and the PIN (Keycloak's
// pupil_login=class form). Nobody ever types a pupil's real name into UMS.
//
// In the data: one group of kind no_school per teacher, with one personal school
// row that only carries the memberships. class.last_used_at is set on these
// classes only. Apps see normal teacher and pupil capacities with school null,
// and `data: "no_school"` in the context token. Everything that changes a class
// happens on UMS's pages, so an app never handles a PIN.
//
// A class nobody has used for 90 days is deleted with its pupils
// (runUnusedClasses). The teacher can close the class code, so that no pupil signs
// in, and can delete a pupil, a class or their own account at any time. Used means: a pupil gets or renews a context token, or the
// teacher opens the class in an app (its members, without use=false) or here.
import { randomBytes, createHash, randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { config } from "./config.js";
import { pool, tx } from "./db.js";
import * as keycloak from "./keycloak.js";
import { removePerson } from "./removal.js";
import { audit, ensureClassMember, ensureMembership, ensurePerson, newPin } from "./people.js";
import { NO_SCHOOL_LIMITS, installation, requireFlow } from "./installation.js";
import { parseFrontMatter, renderMarkdown } from "./legal.js";
import { isPupilAccount } from "./parents.js";
import { madeUpNames, nameKey } from "./madeupnames.js";
import { notice } from "./pupilnotice.js";
import { seal, unseal } from "./wizard.js";

const fail = (status, code, message, details) => Object.assign(new Error(message), { status, code }, details ? { details } : {});
const sha = (s) => createHash("sha256").update(s).digest("hex");

/** The group kind, and the context token's `data` value. */
export const NO_SCHOOL = "no_school";
export const { max_classes: MAX_CLASSES, max_pupils: MAX_PUPILS, unused_delete_days: UNUSED_DAYS } = NO_SCHOOL_LIMITS;
/** New PINs can be shown and printed for this long. */
export const SHEET_MINUTES = 60;
export const DELETE_NOTE = `Work in this class is deleted ${UNUSED_DAYS} days after the class was last used.`;

let kcClient = keycloak;
/** Tests only: a stand-in Keycloak (null puts the real one back). */
export const _setKeycloak = (k) => { kcClient = k ?? keycloak; };

/** The short data agreement (legal/class-agreement.md). */
export const classAgreement = (() => {
  const { meta, body } = parseFrontMatter(readFileSync(new URL("../legal/class-agreement.md", import.meta.url), "utf8"));
  if (!meta.title || !meta.version || !meta.accept) throw new Error("legal/class-agreement.md needs a title, a version and the words to accept");
  // The teacher shows parents the pupils' notice "below" (3.5), so it comes with the agreement.
  const pupils = notice("no-school").sections.map((x) => `<h3>${x.heading}</h3>\n${x.html}`).join("\n");
  return { title: meta.title, version: meta.version, approved: meta.approved, accept: meta.accept,
    html: `${renderMarkdown(body)}\n<h2>The notice pupils see before they sign in for the first time</h2>\n${pupils}` };
})();

/** The page where a teacher looks after one class. */
export const manageUrl = (classId) => `${config.publicUrl}/account/classes/${classId}`;

/** The day a class goes if nobody uses it again. */
export const deleteOn = (lastUsedAt) => new Date(new Date(lastUsedAt).getTime() + UNUSED_DAYS * 86_400_000).toISOString().slice(0, 10);

// --- apps -------------------------------------------------------------------------

/** SQL to add to a "which groups can this person sign in to" filter (alias g), as homeGroups(). */
export const noSchoolGroups = () => ` or g.kind = '${NO_SCHOOL}'`;

/** Does this app take these classes? Only one the site admin ticked, and approved. */
export async function noSchoolAppAllowed(db, appCode) {
  return (await db.query(`select 1 from app where code = $1 and no_school_classes and approved and status = 'active'`, [appCode])).rowCount > 0;
}

/** Apps can't change these classes or their sign-ins: the teacher does that on UMS's page. */
export function refuseNoSchoolWrites(ctx) {
  if (ctx?.data !== NO_SCHOOL) return;
  throw fail(403, "use_ums_class_page", "Classes without a school are looked after on the UMS class page", { url: `${config.publicUrl}/account/classes` });
}

/** Marks classes as used now, so their 90 days start again. Ignores classes at a school. */
export async function touchClasses(db, classIds) {
  if (classIds.length) await db.query(`update class set last_used_at = now() where id = any($1::uuid[]) and last_used_at is not null`, [classIds]);
}

/** A pupil of such a class got or renewed a context token. */
export const usedByPupil = (db, caps) => touchClasses(db, caps.filter((c) => c.r === "pupil").flatMap((c) => c.classes));

/** Refuses a pupil whose class code the teacher has closed (their login is off too, setCodeOpen). */
export async function requireOpenClass(db, personId) {
  const closed = (await db.query(
    `select 1 from class_member cm join class c on c.id = cm.class_id
      where cm.person_id = $1 and cm.role = 'pupil' and cm.status = 'active' and c.code_closed_at is not null limit 1`, [personId])).rowCount > 0;
  if (closed) throw fail(403, "class_code_closed", "Your teacher has closed this class. Ask your teacher.");
}

// --- the teacher ---------------------------------------------------------------------

/**
 * May this account run classes without a school? `reason`: pupil (a pupil's
 * account), email (no checked address) or school (already staff at a school:
 * its pupils belong under the school's agreement).
 */
export async function mayRunClasses(db, account) {
  if (await isPupilAccount(db, account.id)) return { ok: false, reason: "pupil" };
  if (!account.email || !account.email_verified_at) return { ok: false, reason: "email" };
  const staff = (await db.query(
    `select 1 from person p join membership m on m.person_id = p.id join school s on s.id = m.school_id and not s.is_personal
      where p.account_id = $1 and m.role <> 'pupil' and m.status in ('active','pending','invited','suspended') limit 1`, [account.id])).rowCount > 0;
  return staff ? { ok: false, reason: "school" } : { ok: true };
}
export const WHY_NOT = {
  pupil: "A pupil's account can't make a class.",
  email: "Confirm your email address first. Sign out, sign in again and open the link we email you.",
  school: "Your account belongs to a school, so your classes are made by your school. To teach a class of your own outside the school, make another account with a different email address.",
};

async function requireTeacher(db, account) {
  requireFlow("teacherNoSchool");
  const may = await mayRunClasses(db, account);
  if (!may.ok) throw fail(403, `not_allowed_${may.reason}`, WHY_NOT[may.reason]);
}

/** Has this account accepted the agreement as it is now? */
export async function agreed(db, accountId) {
  return (await db.query(`select 1 from class_agreement where account_id = $1 and version = $2 and ended_at is null`, [accountId, classAgreement.version])).rowCount > 0;
}

/** The words beside the product emails box (company design rule 4). Kept with each choice. */
export const PRODUCT_EMAILS = "Email me news about MR-SALIH LTD’s apps, such as new features and new apps. This is optional, and I can change it at any time under My classes.";

/**
 * May we send this teacher product emails? { agreed, chosen_at }, or null if they were never
 * asked, which means no. Nothing sends such emails yet. Whatever does must read this first and
 * put an unsubscribe link in every email (rule 4). Emails about the account don't depend on it.
 */
export const productEmails = async (db, accountId) =>
  (await db.query(`select agreed, chosen_at from product_email_choice where account_id = $1`, [accountId])).rows[0] ?? null;

/** Saves the teacher's choice with its date. The date changes only when the choice does. */
export async function setProductEmails(db, { account, agreed: yes, ip = null, via = "ums" }) {
  const place = await placeOf(db, account.id);
  if (!place) throw fail(403, "agreement_required", "Accept the class agreement first.");
  const changed = (await db.query(
    `insert into product_email_choice (account_id, agreed, wording) values ($1,$2,$3)
     on conflict (account_id) do update set agreed = excluded.agreed, wording = excluded.wording, chosen_at = now()
      where product_email_choice.agreed <> excluded.agreed`, [account.id, yes === true, PRODUCT_EMAILS])).rowCount > 0;
  if (changed) await audit(db, { actorAccount: account.id, actorPerson: place.person_id, capacity: "self", via, groupId: place.group_id, ip,
    action: "noschool.product_emails", targetType: "account", targetId: account.id, after: { agreed: yes === true } });
}

/** This account's person and group for its own classes, or null. */
async function placeOf(db, accountId) {
  return (await db.query(
    `select p.id as person_id, p.group_id, s.id as school_id from person p join "group" g on g.id = p.group_id and g.kind = $2 join school s on s.group_id = g.id
      where p.account_id = $1 and p.status = 'active' and exists (select 1 from membership m where m.person_id = p.id and m.role = 'teacher')`, [accountId, NO_SCHOOL])).rows[0] ?? null;
}

/** The teacher accepts the agreement (recorded, never changed) and gets a group for their classes. */
export async function acceptAgreement(db, { account, name, version, ip = null, via = "ums" }) {
  await requireTeacher(db, account);
  const signer = String(name ?? "").trim().replace(/\s+/g, " ");
  if (signer.length < 2 || signer.length > 120) throw fail(400, "bad_request", "Type your full name.");
  if (version !== classAgreement.version) throw fail(409, "not_current_version", "The agreement has changed. Read it again, then accept it.");
  // One at a time per account, so a second click can't make a second group.
  await db.query(`select 1 from account where id = $1 for update`, [account.id]);
  await db.query(`insert into class_agreement (account_id, signer_name, version, via, ip) values ($1,$2,$3,$4,$5) on conflict (account_id, version) do nothing`,
    [account.id, signer, version, via, ip]);
  let place = await placeOf(db, account.id);
  if (!place) {
    const country = installation().dataRegion;
    const group = (await db.query(`insert into "group" (kind, name, country_code, created_by_account) values ($1, 'My classes', $2, $3) returning id`,
      [NO_SCHOOL, country, account.id])).rows[0];
    await db.query(`insert into subscription (group_id, plan_code, status, created_by, source)
                    select $1, code, 'active', $2, 'default' from plan where is_default and active limit 1`, [group.id, account.id]);
    // Never shown: it carries the memberships. No access rules, no parents.
    const school = (await db.query(
      `insert into school (group_id, name, short_code, country_code, is_personal, access_rules, parent_access)
       values ($1, 'My classes', $2, $3, true, 'off', false) returning id`, [group.id, `own-${randomBytes(8).toString("hex")}`, country])).rows[0];
    const [given, ...rest] = signer.split(" ");
    const person = await ensurePerson(db, { accountId: account.id, groupId: group.id, given, family: rest.join(" ") || null });
    await ensureMembership(db, { personId: person.id, schoolId: school.id, role: "teacher" });
    place = { person_id: person.id, group_id: group.id, school_id: school.id };
  }
  await audit(db, { actorAccount: account.id, actorPerson: place.person_id, capacity: "self", via, groupId: place.group_id, ip,
    action: "noschool.agree", targetType: "account", targetId: account.id, after: { version } });
  return place;
}

// --- the teacher's classes --------------------------------------------------------------

const CLASS = `select c.id, c.name, c.code, c.year_group, c.last_used_at, c.code_closed_at, c.group_id, c.school_id, p.id as teacher_person_id,
    (select count(*) from class_member x where x.class_id = c.id and x.role = 'pupil' and x.status = 'active')::int as pupils
  from class c join class_member cm on cm.class_id = c.id and cm.role = 'teacher' and cm.status = 'active'
  join person p on p.id = cm.person_id where p.account_id = $1 and c.status = 'active' and c.last_used_at is not null`;

export const myNoSchoolClasses = async (db, accountId) => (await db.query(`${CLASS} order by lower(c.name), c.code`, [accountId])).rows;

/** One of the account's own classes (404 for anyone else's). */
export async function ownClass(db, accountId, classId, { lock = false } = {}) {
  const c = /^[0-9a-f-]{36}$/i.test(String(classId)) ? (await db.query(`${CLASS} and c.id = $2${lock ? " for update of c" : ""}`, [accountId, classId])).rows[0] : null;
  if (!c) throw fail(404, "not_found", "No such class");
  return c;
}

export const classPupils = async (db, classId) => (await db.query(
  `select p.id as person_id, p.given_name as name, a.id as account_id, a.username, a.keycloak_sub, a.last_login_at
     from class_member cm join person p on p.id = cm.person_id join account a on a.id = p.account_id
    where cm.class_id = $1 and cm.role = 'pupil' and cm.status = 'active' order by p.given_name`, [classId])).rows;

// Typed by children: no vowels (no words), and nothing that looks like something else.
const CODE_CHARS = "BCDFGHJKMNPQRSTVWXYZ23456789";
async function newClassCode(db) {
  for (let i = 0; i < 20; i++) {
    const code = Array.from({ length: 6 }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join("");
    // Usernames start with it, as a school's pupils' start with its short code.
    const taken = await db.query(`select 1 from school where short_code = lower($1) union all select 1 from class where code = $1 and last_used_at is not null union all select 1 from class where join_code = $1`, [code]);
    if (!taken.rowCount) return code;
  }
  throw new Error("could not find a free class code");
}

const pupilCount = (count, most = MAX_PUPILS) => {
  const n = Number(count);
  if (!Number.isInteger(n) || n < 1 || n > most) throw fail(400, "bad_request", most < 1 ? `This class is full (${MAX_PUPILS} pupils).` : `Type a number of pupils from 1 to ${most}.`);
  return n;
};

/** Runs fn on every item, a few at a time (each is a call or two to Keycloak). */
async function each(items, fn) {
  const queue = [...items];
  // Every call has ended before a failure is thrown, so withLogins can clean up after all of them.
  const done = await Promise.allSettled(Array.from({ length: 5 }, async () => { while (queue.length) await fn(queue.shift()); }));
  const failed = done.find((d) => d.status === "rejected");
  if (failed) throw failed.reason;
}

const dropLogins = (subs, kc) => each(subs, (sub) => kc.deleteUser(sub).catch((e) => console.error("[noschool] delete login:", e.message)));

/**
 * Makes the Keycloak logins first, then runs work(logins) in one transaction.
 * If either fails, none of the logins stay. Returns { made, logins }.
 */
async function withLogins(code, names, kc, work) {
  const logins = [];
  try {
    await each(names, async (name) => {
      const username = `${code.toLowerCase()}.${nameKey(name)}`, pin = newPin();
      const sub = await kc.createUser({ username, firstName: name });
      const login = { name, username, pin, sub };
      logins.push(login);
      await kc.withoutAccountPages(sub);
      await kc.setPin(sub, pin);
    });
    return { made: await tx((db) => work(db, logins)), logins };
  } catch (e) {
    await dropLogins(logins.map((l) => l.sub), kc);
    throw e;
  }
}

async function addPeople(db, cls, logins) {
  for (const l of logins) {
    const account = (await db.query(`insert into account (keycloak_sub, username, display_name, country_code) values ($1,$2,$3,$4) returning id`,
      [l.sub, l.username, l.name, installation().dataRegion])).rows[0];
    const person = await ensurePerson(db, { accountId: account.id, groupId: cls.group_id, given: l.name, family: null });
    await ensureMembership(db, { personId: person.id, schoolId: cls.school_id, role: "pupil" });
    await ensureClassMember(db, { classId: cls.id, personId: person.id, role: "pupil", addedBy: cls.teacher_person_id });
  }
}

/** The problem with a class name, or null. The page says never to put a pupil's name in it. */
export function classNameProblem(name) {
  if (!name) return "Type a name for the class.";
  if (name.length > 60) return "A class name is at most 60 characters.";
  return name.includes("@") ? "Don't put an email address in the class name." : null;
}

/** Makes a class with its pupils. Returns { class_id, sheet }: the sheet's token shows the PINs, once. */
export async function createNoSchoolClass({ account, name, pupils, yearGroup = null, ip = null, via = "ums", kc = kcClient }) {
  await requireTeacher(pool, account);
  const title = String(name ?? "").trim().replace(/\s+/g, " ");
  const problem = classNameProblem(title);
  if (problem) throw fail(400, "bad_request", problem);
  const count = pupilCount(pupils);
  const year = yearGroup === null || yearGroup === "" ? null : Number(yearGroup);
  if (year !== null && (!Number.isInteger(year) || year < 1 || year > 13)) throw fail(400, "bad_request", "Choose a year group from 1 to 13, or leave it empty.");
  const room = async (db) => {
    if (!(await agreed(db, account.id))) throw fail(403, "agreement_required", "Accept the class agreement first.");
    if ((await myNoSchoolClasses(db, account.id)).length >= MAX_CLASSES) throw fail(409, "too_many_classes", `You can have ${MAX_CLASSES} classes at a time. Delete one you no longer use first.`);
  };
  await room(pool);
  const code = await newClassCode(pool);
  const { made, logins } = await withLogins(code, madeUpNames(count), kc, async (db, ls) => {
    await db.query(`select 1 from account where id = $1 for update`, [account.id]);
    await room(db);
    const place = await placeOf(db, account.id);
    const c = (await db.query(
      `insert into class (school_id, group_id, name, code, year_group, join_policy, created_by, last_used_at) values ($1,$2,$3,$4,$5,'closed',$6, now()) returning id, group_id, school_id`,
      [place.school_id, place.group_id, title, code, year, place.person_id])).rows[0];
    await ensureClassMember(db, { classId: c.id, personId: place.person_id, role: "teacher", addedBy: place.person_id });
    await addPeople(db, { ...c, teacher_person_id: place.person_id }, ls);
    await audit(db, { actorAccount: account.id, actorPerson: place.person_id, capacity: `teacher:class:${c.id}`, via, groupId: c.group_id, ip,
      action: "noschool.class_create", targetType: "class", targetId: c.id, after: { pupils: ls.length } });
    return c;
  });
  return { class_id: made.id, sheet: await newSheet({ classId: made.id, accountId: account.id, logins, whole: true }) };
}

/** Adds pupils to a class. Returns { class_id, sheet } with the new pupils' PINs only. */
export async function addPupils({ account, classId, pupils, ip = null, via = "ums", kc = kcClient }) {
  await requireTeacher(pool, account);
  if (!(await agreed(pool, account.id))) throw fail(403, "agreement_required", "Accept the class agreement first.");
  const cls = await ownClass(pool, account.id, classId);
  const mustBeOpen = (c) => { if (c.code_closed_at) throw fail(409, "class_code_closed", "Open the class code first. Then you can add pupils."); };
  mustBeOpen(cls);
  const count = pupilCount(pupils, MAX_PUPILS - cls.pupils);
  const names = madeUpNames(count, (await classPupils(pool, cls.id)).map((p) => p.name));
  const { logins } = await withLogins(cls.code, names, kc, async (db, ls) => {
    const now = await ownClass(db, account.id, classId, { lock: true });
    mustBeOpen(now);
    pupilCount(count, MAX_PUPILS - now.pupils);
    await addPeople(db, now, ls);
    await touchClasses(db, [cls.id]);
    await audit(db, { actorAccount: account.id, actorPerson: cls.teacher_person_id, capacity: `teacher:class:${cls.id}`, via, groupId: cls.group_id, ip,
      action: "noschool.pupils_add", targetType: "class", targetId: cls.id, after: { pupils: ls.length } });
  });
  return { class_id: cls.id, sheet: await newSheet({ classId: cls.id, accountId: account.id, logins, whole: false }) };
}

/**
 * New PINs, for one pupil (personId) or the whole class. The old PIN stops
 * working and the pupil is signed out; a pupil who has signed in before is told
 * at the next sign-in. Works while the switch is off.
 */
export async function newPins({ account, classId, personId = null, ip = null, via = "ums", kc = kcClient }) {
  const cls = await ownClass(pool, account.id, classId);
  const all = await classPupils(pool, cls.id);
  const who = personId ? all.filter((p) => p.person_id === personId) : all;
  if (!who.length) throw fail(404, "not_found", "No such pupil");
  const logins = [];
  await each(who, async (p) => {
    const pin = newPin();
    await kc.setPin(p.keycloak_sub, pin);
    await kc.endUserSessions(p.keycloak_sub);
    logins.push({ name: p.name, pin });
  });
  await tx(async (db) => {
    await touchClasses(db, [cls.id]);
    for (const p of who.filter((x) => x.last_login_at)) {
      await db.query(`insert into account_notice (account_id, person_id, kind, actor_person_id, actor_role) values ($1,$2,'pin_reset',$3,'teacher')`, [p.account_id, p.person_id, cls.teacher_person_id]);
    }
    await audit(db, { actorAccount: account.id, actorPerson: cls.teacher_person_id, capacity: `teacher:class:${cls.id}`, via, groupId: cls.group_id, ip,
      action: "noschool.pins_reset", targetType: personId ? "person" : "class", targetId: personId ?? cls.id, after: { pupils: who.length } });
  });
  return { class_id: cls.id, sheet: await newSheet({ classId: cls.id, accountId: account.id, logins, whole: !personId }) };
}

// --- the class code ------------------------------------------------------------------------

/**
 * Closes the class code when the class has finished, or opens it again. Closed:
 * every pupil is signed out and can't sign in (their Keycloak login is off, and
 * requireOpenClass refuses them), and nothing is deleted. Only the teacher closes
 * it: it never closes because every slot is in use. Works while the switch is off.
 */
export async function setCodeOpen({ account, classId, open, ip = null, via = "ums", kc = kcClient }) {
  const cls = await ownClass(pool, account.id, classId);
  const logins = (on) => classPupils(pool, cls.id).then((all) => each(all, async (p) => {
    await kc.setEnabled(p.keycloak_sub, on);
    if (!on) await kc.endUserSessions(p.keycloak_sub);
  }));
  // The database decides who gets in, so it says "open" last and "closed" first:
  // if Keycloak fails half way, the class counts as closed and the teacher tries again.
  if (open) await logins(true);
  await tx(async (db) => {
    await db.query(`update class set code_closed_at = case when $2 then null else coalesce(code_closed_at, now()) end where id = $1`, [cls.id, open]);
    await touchClasses(db, [cls.id]);
    await audit(db, { actorAccount: account.id, actorPerson: cls.teacher_person_id, capacity: `teacher:class:${cls.id}`, via, groupId: cls.group_id, ip,
      action: open ? "noschool.code_open" : "noschool.code_close", targetType: "class", targetId: cls.id });
  });
  if (!open) await logins(false);
}

// --- the PIN sheet -------------------------------------------------------------------------

/** Keeps new PINs for an hour, readable only with the token returned (it is only in the page's address). */
async function newSheet({ classId, accountId, logins, whole }) {
  const token = randomBytes(32).toString("base64url");
  const rows = logins.map(({ name, pin }) => ({ name, pin })).sort((a, b) => a.name.localeCompare(b.name));
  await pool.query(`insert into class_pin_sheet (id_hash, class_id, account_id, sealed, expires_at) values ($1,$2,$3,$4, now() + make_interval(mins => $5))`,
    [sha(token), classId, accountId, seal(token, { rows, whole }), SHEET_MINUTES]);
  return token;
}

/** { rows: [{ name, pin }], whole } for the teacher who made it, or null once the hour is over. */
export async function readSheet(db, { token, classId, accountId }) {
  if (!/^[\w-]{43}$/.test(String(token ?? ""))) return null;
  const r = (await db.query(`select sealed from class_pin_sheet where id_hash = $1 and class_id = $2 and account_id = $3 and expires_at > now()`, [sha(token), classId, accountId])).rows[0];
  return r ? unseal(token, r.sealed) : null;
}

export const sweepSheets = (db) => db.query(`delete from class_pin_sheet where expires_at < now()`);

// --- deleting -------------------------------------------------------------------------------

/**
 * Deletes pupils' accounts, in the caller's transaction. Each writes a removed
 * row to the apps' feed (migration 044), with the class when the whole class
 * goes. Returns the Keycloak ids to delete once it is committed.
 */
async function deletePupils(db, personIds, { reason, classId = null }) {
  await db.query(`select set_config('ums.removal_reason', $1, true), set_config('ums.removal_class', $2, true)`, [reason, classId ?? ""]);
  const accounts = (await db.query(`select a.id, a.keycloak_sub from person p join account a on a.id = p.account_id where p.id = any($1::uuid[])`, [personIds])).rows;
  const ids = accounts.map((a) => a.id);
  await db.query(`delete from class_member where person_id = any($1::uuid[])`, [personIds]);
  await db.query(`delete from membership where person_id = any($1::uuid[])`, [personIds]);
  await db.query(`delete from account_notice where person_id = any($1::uuid[])`, [personIds]);
  await db.query(`delete from activity_event where person_id = any($1::uuid[])`, [personIds]);
  await db.query(`delete from person where id = any($1::uuid[])`, [personIds]);
  await db.query(`delete from app_access where account_id = any($1::uuid[])`, [ids]);
  await db.query(`delete from account where id = any($1::uuid[])`, [ids]);
  await db.query(`select set_config('ums.removal_reason', '', true), set_config('ums.removal_class', '', true)`);
  return accounts.map((a) => a.keycloak_sub);
}

/**
 * Deletes a whole class with its pupils, in the caller's transaction. Apps get a removed row for
 * each pupil, then one class_removed row, also when the class has no pupils left (migration 046).
 * Returns the Keycloak ids to delete after it.
 */
export async function deleteClass(db, classId, reason) {
  const pupils = (await db.query(`select person_id from class_member where class_id = $1 and role = 'pupil'`, [classId])).rows.map((r) => r.person_id);
  const subs = await deletePupils(db, pupils, { reason, classId });
  await db.query(
    `insert into account_change (person_id, group_id, class_id, change, reason, apps)
     select p.id, p.group_id, cm.class_id, 'class_removed', $2, person_apps(p.group_id, p.account_id)
       from class_member cm join person p on p.id = cm.person_id where cm.class_id = $1 and cm.role = 'teacher' limit 1`, [classId, reason]);
  await db.query(`delete from class_member where class_id = $1`, [classId]);
  await db.query(`delete from activity_event where class_id = $1`, [classId]);
  await db.query(`delete from class where id = $1`, [classId]);
  return subs;
}

/** Every class of a teacher whose account is being removed (src/removal.js). */
export async function deleteTeachersClasses(db, personId) {
  const subs = [];
  const ids = (await db.query(`select c.id from class c join class_member cm on cm.class_id = c.id and cm.role = 'teacher' where cm.person_id = $1 and c.last_used_at is not null for update of c`, [personId])).rows;
  for (const c of ids) subs.push(...await deleteClass(db, c.id, "class_deleted"));
  return subs;
}

/** The teacher deletes a class. */
export async function deleteOwnClass({ account, classId, ip = null, via = "ums", kc = kcClient }) {
  const subs = await tx(async (db) => {
    const cls = await ownClass(db, account.id, classId, { lock: true });
    const gone = await deleteClass(db, cls.id, "class_deleted");
    await audit(db, { actorAccount: account.id, actorPerson: cls.teacher_person_id, capacity: `teacher:class:${cls.id}`, via, groupId: cls.group_id, ip,
      action: "noschool.class_delete", targetType: "class", targetId: cls.id, after: { pupils: gone.length } });
    return gone;
  });
  await dropLogins(subs, kc);
  return { pupils: subs.length };
}

/** The teacher removes one pupil. The last one goes only with the class, so that apps hear the class went. */
export async function removePupil({ account, classId, personId, ip = null, via = "ums", kc = kcClient }) {
  const subs = await tx(async (db) => {
    const cls = await ownClass(db, account.id, classId, { lock: true });
    const pupils = await classPupils(db, cls.id);
    if (!pupils.some((p) => p.person_id === personId)) throw fail(404, "not_found", "No such pupil");
    if (pupils.length === 1) throw fail(409, "last_pupil", "This is the last pupil in the class. Delete the class instead.");
    const gone = await deletePupils(db, [personId], { reason: "class_pupil_removed" });
    await touchClasses(db, [cls.id]);
    await audit(db, { actorAccount: account.id, actorPerson: cls.teacher_person_id, capacity: `teacher:class:${cls.id}`, via, groupId: cls.group_id, ip,
      action: "noschool.pupil_remove", targetType: "person", targetId: personId });
    return gone;
  });
  await dropLogins(subs, kc);
}

/**
 * What deleting their own account means for this teacher, or null if they can't
 * do it here. `keepsLogin`: the account is also used for something else, such as
 * a child's account or a school, so only the classes and what belongs to them go.
 */
export async function ownAccountPlan(db, account) {
  const place = await placeOf(db, account.id);
  if (!place || account.is_platform_admin) return null;
  const others = (await db.query(`select count(*)::int as n from person where account_id = $1 and id <> $2`, [account.id, place.person_id])).rows[0].n;
  return { ...place, keepsLogin: others > 0, classes: (await myNoSchoolClasses(db, account.id)).length };
}

/** The teacher deletes their own account, with their classes, pupils and logins. The agreement record stays, ended. */
export async function deleteOwnAccount({ account, ip = null, via = "ums", kc = kcClient }) {
  const pupilLogins = [];
  const done = await tx(async (db) => {
    await db.query(`select 1 from account where id = $1 for update`, [account.id]);
    const plan = await ownAccountPlan(db, account);
    if (!plan) throw fail(409, "cannot_delete_account", "We can't delete this account here. Write to privacy@mr-salih.org.");
    // The teacher's own login goes inside the transaction (a failure undoes it all), the pupils' after it.
    await removePerson(db, plan.person_id, { reason: "account_closed", deleteLogin: (sub) => (sub === account.keycloak_sub ? kc.deleteUser(sub) : pupilLogins.push(sub)) });
    await db.query(`update class_agreement set ended_at = now(), ended_reason = 'account closed' where account_id = $1 and ended_at is null`, [account.id]);
    await audit(db, { actorAccount: account.id, capacity: "self", via, groupId: plan.group_id, ip, action: "noschool.account_close", targetType: "account", targetId: account.id,
      after: { classes: plan.classes, pupils: pupilLogins.length, login_kept: plan.keepsLogin } });
    return plan;
  });
  await dropLogins(pupilLogins, kc);
  return done;
}

const UNUSED = `last_used_at < $1::timestamptz - make_interval(days => ${UNUSED_DAYS})`;
/** How many classes are past their 90 days now. */
export const unusedClasses = async (db, now = new Date()) => (await db.query(`select count(*)::int as n from class where ${UNUSED}`, [now])).rows[0].n;

/**
 * Deletes classes nobody has used for 90 days. Always on: the teacher and the
 * pupils were told it happens.
 */
export async function runUnusedClasses({ now = new Date(), deleteLogin = (sub) => kcClient.deleteUser(sub), log = () => {} } = {}) {
  const deleted = [];
  for (const { id } of (await pool.query(`select id from class where ${UNUSED} order by last_used_at`, [now])).rows) {
    const subs = await tx(async (db) => {
      // Again, under a lock: someone may have opened it just now.
      const c = (await db.query(`select id, group_id, last_used_at from class where id = $2 and ${UNUSED} for update`, [now, id])).rows[0];
      if (!c) return null;
      const gone = await deleteClass(db, c.id, "class_unused_90_days");
      await audit(db, { capacity: "system", via: "retention", groupId: c.group_id, action: "noschool.class_expired", targetType: "class", targetId: c.id,
        after: { last_used_at: c.last_used_at, pupils: gone.length } });
      return gone;
    });
    if (!subs) continue;
    await dropLogins(subs, { deleteUser: deleteLogin });
    deleted.push(id);
    log(`class ${id}: deleted, not used for ${UNUSED_DAYS} days`);
  }
  return { deleted };
}

/** Runs runUnusedClasses with the retention sweep's timing, and drops old PIN sheets every 10 minutes. */
export function startClassSweep({ deleteLogin }) {
  const go = () => runUnusedClasses({ deleteLogin, log: (m) => console.log(`[noschool] ${m}`) }).catch((e) => console.error("[noschool] sweep failed:", e.message));
  setTimeout(go, 50_000).unref();
  setInterval(go, config.retention.sweepHours * 3600_000).unref();
  setInterval(() => sweepSheets(pool).catch((e) => console.error("[noschool] sheets:", e.message)), 600_000).unref();
}
