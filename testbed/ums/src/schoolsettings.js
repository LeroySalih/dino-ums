// School settings with private defaults, and each school's breach contact
// (GDPR design rules 5, 8, 11 and 16; Leroy, Dec 20 2026; GDPR day 3).
// migrations/027_school_settings.sql, docs/design/14-school-settings.md.
//
// Only the school changes these, from its school admin page. Apps read them
// with GET /v1/me/school-settings and must not offer what is off. Site admin
// and the admin connector can see them but not change them.
import { appOnSql } from "./appschools.js";
import { audit } from "./people.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/** No anonymous total covers fewer pupils than this (rule 11). */
export const TOTALS_MIN_PUPILS = 10;

/** Parents see class or school averages only for groups this big, and only the average. */
export const PARENT_AVERAGE_MIN_GROUP = 10;

/**
 * The switches, in the order the school page shows them. `default` is the
 * most private value the rule allows (and the column default in 027), except
 * the items a parent sees (item: its name for apps): scores, practice and topics start on
 * and schools can turn them off; working out, written answers and averages start off (Leroy, Dec 30 and 31 2026).
 * Their columns (064, 067) are null until a school changes one, so the value here is the only place they start from.
 */
export const SETTINGS = [
  { key: "leaderboards", column: "pupil_leaderboards", default: false, part: "pupils",
    label: "Leaderboards", help: "Apps may show pupils' names or scores on a leaderboard." },
  { key: "rankings", column: "pupil_rankings", default: false, part: "pupils",
    label: "Rankings", help: "Apps may show a pupil where they rank against other pupils." },
  { key: "sharing", column: "pupil_sharing", default: false, part: "pupils",
    label: "Showing work to other pupils", help: "Apps may show a pupil's work to other pupils (for example, a class gallery)." },
  { key: "parent_access", column: "parent_access", default: true, part: "parents",
    label: "Parent access", help: "Parents linked to a pupil can see what is ticked below, in the apps. Off: they see nothing at all." },
  { key: "parent_scores", column: "parent_scores", default: true, part: "parents", item: "scores",
    label: "Tests and scores", help: "Parents see the tests their child has handed in, with the scores." },
  { key: "parent_practice", column: "parent_practice", default: true, part: "parents", item: "practice",
    label: "Recent practice", help: "Parents see what their child has practised lately." },
  { key: "parent_topics", column: "parent_topics", default: true, part: "parents", item: "topics",
    label: "Progress by topic", help: "Parents see how their child is getting on in each topic." },
  { key: "parent_working_out", column: "parent_working_out", default: false, part: "parents", item: "working_out",
    label: "Working out", help: "Parents see what their child writes or draws to work out an answer, in tests and in extra practice a teacher set, once the child has handed them in, never in practice they chose themselves. This one tick covers both. The app tells the pupil so. A pupil may write something here that they meant only for their teacher." },
  { key: "parent_written_answers", column: "parent_written_answers", default: false, part: "parents", item: "written_answers",
    label: "Written answers", help: "Parents see the answers their child writes in Reading Ranger, in tests the child has handed in. The app tells the pupil so." },
  { key: "parent_averages", column: "parent_averages", default: false, part: "parents", item: "averages",
    label: "Class and school averages for parents", help: `Parents also see the class or school average, only for groups of ${PARENT_AVERAGE_MIN_GROUP} or more pupils, and only the average (no rankings, highest or lowest scores).` },
  { key: "anonymised_use", column: "anonymised_use", default: false, part: "data_use",
    label: "Share anonymous totals", help: `mr-salih.org may make totals from the school's data, to compare results between schools and improve the apps. In return, your school gets the totals of the other schools that share theirs (we are still building this comparison). No school is named, and no total covers fewer than ${TOTALS_MIN_PUPILS} pupils.` },
  { key: "identifiable_use", column: "identifiable_use", default: false, part: "data_use",
    label: "Identifiable use", help: "mr-salih.org may use results that name the school (for example, the school's own learning-gains results)." },
  // What a class link or join code asks a pupil for (GDPR rule 2, Leroy Dec 21 2026):
  // a username and a password, and names only if the school switches that on. It
  // never asks for an email address (Dec 23 2026): only school staff can add one.
  { key: "join_ask_names", column: "join_ask_names", default: false, part: "join",
    label: "Ask for names", help: "Pupils type their first and last name when they join a class. Off: only a username and a password." },
  { key: "pupil_emails", column: "pupil_emails", default: false, part: "join",
    label: "Record pupils' email addresses", help: "School admins can add an email address for a pupil. Pupils are never asked for one, and can't sign in with it. It is used only for the pupil's account, for example to choose a new password." },
];
const BY_KEY = new Map(SETTINGS.map((s) => [s.key, s]));
/** What a school may let its parents see, item by item. */
const ITEMS = SETTINGS.filter((s) => s.item);
const COLUMNS = SETTINGS.map((s) => s.column).join(", ");

export const ALERT_METHODS = ["email", "email_and_phone"];

/** The flat setting values for a school row: { leaderboards: false, ... }. */
function flat(row) {
  return Object.fromEntries(SETTINGS.map((s) => [s.key, row[s.column] ?? s.default]));
}

/** What apps get: the settings grouped by who they are about. */
export function settingsView(row) {
  const v = flat(row);
  return {
    pupils: { leaderboards: v.leaderboards, rankings: v.rankings, sharing: v.sharing },
    parents: { access: v.parent_access,
      averages: { on: v.parent_averages, min_group: PARENT_AVERAGE_MIN_GROUP, average_only: true },
      // The final answer for each item: nothing while parent access is off.
      sees: Object.fromEntries(ITEMS.map((s) => [s.item, v.parent_access && v[s.key]])) },
    data_use: { anonymised: v.anonymised_use, identifiable: v.identifiable_use, min_pupils: TOTALS_MIN_PUPILS },
    // Joining never asks for an email address (rule 2); `email` stays for apps that read it.
    join: { names: v.join_ask_names, email: false },
  };
}

/** SQL: which items school s lets its linked parents see, as a json object. */
export const PARENT_ITEMS_SQL = `json_build_object(${ITEMS.map((x) => `'${x.item}', s.parent_access and coalesce(s.${x.column}, ${x.default})`).join(", ")})`;
export const PARENT_ITEMS = ITEMS.map((x) => x.item);

async function schoolRow(db, schoolId, lock = false) {
  const s = (await db.query(`select id, group_id, name, email_domain, ${COLUMNS}, breach_contact_person_id, breach_contact_email,
      breach_alert_method, breach_contact_phone from school where id = $1${lock ? " for update" : ""}`, [schoolId])).rows[0];
  if (!s) throw fail(404, "not_found", "No such school");
  return s;
}

/** A school's settings: { values: { key: bool }, view: settingsView }. */
export async function schoolSettings(db, schoolId) {
  const s = await schoolRow(db, schoolId);
  return { school_id: s.id, values: flat(s), ...settingsView(s) };
}

/**
 * Changes some of a school's settings. `values` is { key: bool }; keys left
 * out keep their value. Audited with before and after (no people in it).
 */
export async function setSchoolSettings(db, { schoolId, values, actor }) {
  if (!values || typeof values !== "object") throw fail(400, "bad_request", "values must be an object");
  const changes = {};
  for (const [k, v] of Object.entries(values)) {
    const s = BY_KEY.get(k);
    if (!s) throw fail(400, "bad_request", `No setting called ${k}`);
    if (typeof v !== "boolean") throw fail(400, "bad_request", `${k} must be true or false`);
    changes[k] = v;
  }
  const row = await schoolRow(db, schoolId, true);
  const before = flat(row);
  const changed = Object.keys(changes).filter((k) => before[k] !== changes[k]);
  if (changed.length) {
    const sets = changed.map((k, i) => `${BY_KEY.get(k).column} = $${i + 2}`).join(", ");
    await db.query(`update school set ${sets} where id = $1`, [schoolId, ...changed.map((k) => changes[k])]);
    await audit(db, { ...auditActor(actor), groupId: row.group_id, action: "school.settings", targetType: "school", targetId: schoolId,
      before: Object.fromEntries(changed.map((k) => [k, before[k]])), after: Object.fromEntries(changed.map((k) => [k, changes[k]])) });
  }
  return { school_id: schoolId, values: { ...before, ...changes }, changed };
}

/** Active staff at the school who can be the breach contact (not pupils or parents), with an email login. */
export async function breachContactChoices(db, schoolId) {
  return (await db.query(
    `select distinct on (p.id) p.id as person_id, short_name(p.given_name, p.family_name) as name, p.given_name, p.family_name,
            school_role_label(m.school_id, m.role) as role_label, m.role = 'school_admin' as is_admin
       from membership m join person p on p.id = m.person_id join account a on a.id = p.account_id
      where m.school_id = $1 and m.status = 'active' and p.status = 'active' and a.status = 'active' and a.email is not null
        and m.role not in ('pupil','guardian')
      order by p.id, (m.role = 'school_admin') desc`, [schoolId])).rows
    .sort((x, y) => String(x.name).localeCompare(String(y.name)));
}

/**
 * Who mr-salih.org tells first about a breach of this school's data, and how.
 * A chosen person who has left (or is no longer active staff) falls back to
 * the school admins, so a school always has a contact while it has an admin.
 * `recipients` carries email addresses: only for UMS's own pages and the
 * breach procedure, never for apps or the admin connector.
 */
export async function breachContact(db, schoolId) {
  const s = await schoolRow(db, schoolId);
  const choices = await breachContactChoices(db, schoolId);
  const chosen = s.breach_contact_person_id ? choices.find((c) => c.person_id === s.breach_contact_person_id) : null;
  const people = chosen ? [chosen] : choices.filter((c) => c.is_admin);
  const ids = people.map((p) => p.person_id);
  const emails = ids.length ? (await db.query(
    `select p.id as person_id, a.email from person p join account a on a.id = p.account_id where p.id = any($1::uuid[])`, [ids])).rows : [];
  const byId = new Map(emails.map((e) => [e.person_id, e.email]));
  return {
    school_id: s.id,
    contact: chosen ? "person" : "school_admins",
    person_id: chosen?.person_id ?? null,
    chosen_has_left: Boolean(s.breach_contact_person_id && !chosen),
    people: people.map((p) => ({ person_id: p.person_id, name: p.name, given_name: p.given_name, family_name: p.family_name, role_label: p.role_label })),
    extra_email: s.breach_contact_email ?? null,
    method: s.breach_alert_method,
    phone: s.breach_contact_phone ?? null,
    recipients: [...people.map((p) => ({ person_id: p.person_id, email: byId.get(p.person_id) ?? null })),
      ...(s.breach_contact_email ? [{ person_id: null, email: s.breach_contact_email }] : [])].filter((r) => r.email),
  };
}

const EMAIL = /^[^\s@]+@([^\s@]+\.[^\s@]+)$/;
const PHONE = /^\+?[0-9][0-9 ()-]{5,22}[0-9]$/;

/**
 * Sets a school's breach contact. personId null = the school admins.
 * extraEmail optional (blank clears it); it must be on the school's email
 * domain (or a subdomain) when the school has one. method "email_and_phone"
 * needs a phone number.
 */
export async function setBreachContact(db, { schoolId, personId = null, extraEmail = "", method = "email", phone = "", actor }) {
  if (!ALERT_METHODS.includes(method)) throw fail(400, "bad_request", `method must be one of ${ALERT_METHODS.join(", ")}`);
  const row = await schoolRow(db, schoolId, true);
  if (personId) {
    const ok = (await breachContactChoices(db, schoolId)).some((c) => c.person_id === personId);
    if (!ok) throw fail(400, "bad_request", "The breach contact must be an active member of staff at the school with an email sign-in");
  }
  const email = String(extraEmail ?? "").trim().toLowerCase() || null;
  if (email) {
    const m = EMAIL.exec(email);
    if (!m || email.length > 200) throw fail(400, "bad_request", "The extra address is not an email address");
    const dom = row.email_domain ? String(row.email_domain).toLowerCase() : null;
    if (dom && m[1] !== dom && !m[1].endsWith(`.${dom}`)) throw fail(400, "bad_request", `The extra address must be on the school's own domain (${dom})`);
  }
  const tel = String(phone ?? "").trim() || null;
  if (tel && !PHONE.test(tel)) throw fail(400, "bad_request", "The phone number can have only digits, spaces, brackets, dashes and a + at the start");
  if (method === "email_and_phone" && !tel) throw fail(400, "bad_request", "Give a phone number to be called on");
  const before = { person_id: row.breach_contact_person_id ?? null, extra_email: Boolean(row.breach_contact_email), method: row.breach_alert_method, phone: Boolean(row.breach_contact_phone) };
  await db.query(`update school set breach_contact_person_id = $2, breach_contact_email = $3, breach_alert_method = $4, breach_contact_phone = $5 where id = $1`,
    [schoolId, personId, email, method, tel]);
  // The audit log keeps ids and whether an address or phone is set, never the address or number.
  await audit(db, { ...auditActor(actor), groupId: row.group_id, action: "school.breach_contact", targetType: "school", targetId: schoolId,
    before, after: { person_id: personId, extra_email: Boolean(email), method, phone: Boolean(tel) } });
  return breachContact(db, schoolId);
}

/** For the admin connector and site admin reads: no addresses or numbers, only whether they are set. */
export function breachContactSummary(b) {
  return { contact: b.contact, person_id: b.person_id, chosen_has_left: b.chosen_has_left,
    people: b.people.map((p) => ({ person_id: p.person_id, name: p.name })),
    extra_email_set: Boolean(b.extra_email), method: b.method, phone_set: Boolean(b.phone) };
}

/**
 * The settings of the schools a context token's person belongs to in its
 * group (active membership of any role), for apps.
 */
// `app_on`: is the asking app (appCode) approved and switched on at that school? The same rule as signing in to it
// (appEnabledFor, src/agreements.js). Not about the licence. Apps take a missing value as off.
export async function settingsForPerson(db, { personId, groupId, appCode = null }) {
  const rows = (await db.query(
    `select s.id, ${COLUMNS},
            ${appOnSql("s.id", "$3")} as app_on
       from school s
      where s.group_id = $2 and s.status = 'active'
        and (exists (select 1 from membership m where m.person_id = $1 and m.school_id = s.id and m.status = 'active')
          or exists (select 1 from guardianship g join membership m on m.person_id = g.pupil_person_id and m.role = 'pupil' and m.status = 'active'
                      where g.guardian_person_id = $1 and g.status = 'active' and m.school_id = s.id))
      order by s.name`, [personId, groupId, appCode])).rows;
  return rows.map((r) => ({ school_id: r.id, app_on: r.app_on, ...settingsView(r) }));
}

/**
 * Whether a pupil's work may go into anonymous totals (rule 11): every school
 * they are a pupil at has opted in, and neither they nor a parent objected.
 */
export async function inTotals(db, personId) {
  return (await db.query(
    `select coalesce(bool_and(s.anonymised_use) and not bool_or(p.no_anonymous_totals), false) as ok
       from person p join membership m on m.person_id = p.id and m.role = 'pupil' and m.status = 'active'
       join school s on s.id = m.school_id where p.id = $1`, [personId])).rows[0].ok;
}

/** Records, or takes back, a pupil's (or their parent's) objection to anonymous totals. */
export async function setTotalsObjection(db, { personId, objects, actor }) {
  if (typeof objects !== "boolean") throw Object.assign(new Error("objects must be true or false"), { status: 400, code: "bad_request" });
  const p = (await db.query(`select group_id, no_anonymous_totals from person where id = $1 for update`, [personId])).rows[0];
  if (!p) throw Object.assign(new Error("No such person"), { status: 404, code: "not_found" });
  await db.query(`update person set no_anonymous_totals = $2 where id = $1`, [personId, objects]);
  await audit(db, { ...auditActor(actor), groupId: p.group_id, action: "person.totals_objection", targetType: "person", targetId: personId,
    before: { objects: p.no_anonymous_totals }, after: { objects } });
  return { person_id: personId, objects };
}

/**
 * True for a parent and nothing else (no other membership) whose children's
 * schools have all switched parent access off: /v1/context refuses them with
 * parent_access_off. Staff are checked by the caller.
 */
export async function parentAccessBlocked(db, personId) {
  const p = (await db.query(
    `select exists (select 1 from membership where person_id = $1 and status = 'active' and role <> 'guardian') as other,
            exists (select 1 from membership m join school s on s.id = m.school_id
                     where m.person_id = $1 and m.status = 'active' and m.role = 'guardian' and not s.parent_access)
              or exists (select 1 from guardianship g join person c on c.id = g.pupil_person_id
                          where g.guardian_person_id = $1 and g.status = 'active' and c.status = 'active' and not parent_access_allowed(c.id)) as off,
            exists (select 1 from membership m join school s on s.id = m.school_id
                     where m.person_id = $1 and m.status = 'active' and m.role = 'guardian' and s.parent_access)
              or exists (select 1 from guardianship g join person c on c.id = g.pupil_person_id
                          where g.guardian_person_id = $1 and g.status = 'active' and c.status = 'active' and child_visible(c.id)) as allowed`,
    [personId])).rows[0];
  return !p.other && p.off && !p.allowed;
}

const auditActor = (a = {}) => ({ actorAccount: a.accountId ?? null, actorPerson: a.personId ?? null, capacity: a.capacity ?? null, via: a.via ?? null });
