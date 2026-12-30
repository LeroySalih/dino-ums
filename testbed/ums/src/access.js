// Pupil data access rules (Leroy, Dec 17 2026; migrations/024_access_rules.sql).
//
// For each pupil, UMS works out what a person may do to each field, through
// the app that is asking:
//   1. the person's roles at the school (only roles the school still uses);
//   2. the school's rules for those roles; a rule reaches some pupils (the
//      person's own classes, or the whole school) and gives actions on a
//      field group. Several rules add together. Deny by default.
//   3. the school's additional fields (src/pupilfields.js) each say which roles
//      may see and change them; which pupils follows from the role;
//   4. the overlap with what the school approved for the app.
// A field the person may not read comes back as "restricted", the same on
// every pupil whether the value is empty or not. Pupils the person can't
// reach at all are left out.
//
// Each school has a switch (school.access_rules): off = today's behaviour;
// shadow = work out the new answer, log only ids and field names where it
// differs, and still return today's; on = return the new answer. If the check
// fails while on, UMS refuses rather than return data (fail closed).
import { appOff, schoolShownSql, staffAt } from "./appschools.js";
import { requireAppFlow } from "./installation.js";
import { audit, renamePerson } from "./people.js";
import { open, seal } from "./fieldcrypt.js";
import { capacityForClass } from "./caps.js";
import { requireWritable } from "./agreements.js";
import { why } from "./why.js";

export const ACTIONS = ["create", "read", "update", "delete"];
export const REACHES = ["own_classes", "year_group", "school"];
/** What an app asks for, and a school approves, to use the school's additional fields. */
export const ADDITIONAL = "additional";
/** Which pupils a role's additional fields are for. */
export const fieldReach = (role) => ({ teacher: "own_classes", year_leader: "year_group", pupil: "self", guardian: "children" }[role] ?? "school");
export const MODES = ["off", "shadow", "on"];
export const RESTRICTED = "restricted";
const KEY = /^[a-z][a-z0-9_]{0,39}$/;

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/** The standard pupil fields UMS holds, in display order. A school's additional fields are in src/pupilfields.js. */
export async function pupilFields(db) {
  return (await db.query(`select key, label, encrypted, kind from pupil_field where school_id is null order by position, key`)).rows;
}

export async function accessMode(db, schoolId) {
  return (await db.query(`select access_rules from school where id = $1`, [schoolId])).rows[0]?.access_rules ?? "off";
}

/** field key -> group keys holding it, for one school. */
async function groupsByField(db, schoolId) {
  const m = new Map();
  for (const r of (await db.query(`select group_key, field_key from field_group_field where school_id = $1`, [schoolId])).rows) {
    if (!m.has(r.field_key)) m.set(r.field_key, new Set());
    m.get(r.field_key).add(r.group_key);
  }
  return m;
}

/**
 * The rules that apply to a person at a school, through an app, with the
 * app's approval already applied: [{ role, reach, group_key, actions }].
 * A rule whose group the app has no approval for drops out; its actions are
 * cut to what the school approved for the app.
 */
export async function effectiveRules(db, { personId, schoolId, appCode }) {
  const rows = (await db.query(
    `select r.role, r.reach, r.group_key,
            array(select a from unnest(r.actions) a where a = any(sa.actions) order by array_position(array['create','read','update','delete'], a)) as actions
       from access_rule r
       join school_role sr on sr.school_id = r.school_id and sr.role = r.role and sr.archived_at is null
       join school_app_scope sa on sa.school_id = r.school_id and sa.app_code = $3 and sa.group_key = r.group_key
      where r.school_id = $2
        and exists (select 1 from membership m where m.person_id = $1 and m.school_id = r.school_id and m.role = r.role and m.status = 'active')
      order by r.role, r.reach, r.group_key`, [personId, schoolId, appCode])).rows;
  return rows.filter((r) => r.actions.length);
}

/**
 * The school's additional fields this person's roles may see or change through
 * the app: [{ role, reach, field, label, kind, subject, secure, actions }].
 * A secure field needs the app to be approved for the sensitive group.
 */
async function additionalGrants(db, { personId, schoolId, appCode }) {
  const rows = (await db.query(
    `select fr.role, fr.can_write, f.key as field, f.label, f.kind, f.subject, f.secure, sa.actions as approved
       from pupil_field f
       join pupil_field_role fr on fr.field_key = f.key
       join school_app_scope sa on sa.school_id = f.school_id and sa.app_code = $3 and sa.group_key = case when f.secure then 'sensitive' else $4 end
      where f.school_id = $2
        and case when fr.role = 'guardian' then exists (
              select 1 from guardianship g join membership m on m.person_id = g.pupil_person_id and m.role = 'pupil' and m.status = 'active'
               where g.guardian_person_id = $1 and g.status = 'active' and m.school_id = f.school_id)
            else exists (
              select 1 from membership m join school_role sr on sr.school_id = m.school_id and sr.role = m.role and sr.archived_at is null
               where m.person_id = $1 and m.school_id = f.school_id and m.role = fr.role and m.status = 'active') end
      order by f.position, lower(f.label), fr.role`, [personId, schoolId, appCode, ADDITIONAL])).rows;
  return rows.map(({ can_write, approved, ...r }) => ({ ...r, reach: fieldReach(r.role), actions: approved.filter((x) => can_write || x === "read") }))
    .filter((r) => r.actions.length);
}

/**
 * Which of `pupilIds` each reach covers for this person at this school, as
 * { within: Map(reach -> Set), taught: Map(pupilId -> Set(subject)) }. taught
 * holds the subjects of the person's own classes with that pupil in them.
 */
async function reachable(db, { personId, schoolId, pupilIds, reaches }) {
  const within = new Map(), taught = new Map();
  if (!pupilIds.length) return { within, taught };
  const ids = async (sql, params) => new Set((await db.query(sql, params)).rows.map((r) => r.person_id));
  const PUPILS = `select distinct m.person_id from membership m where m.school_id = $1 and m.role = 'pupil' and m.status = 'active' and m.person_id = any($2::uuid[])`;
  if (reaches.has("school")) within.set("school", await ids(PUPILS, [schoolId, pupilIds]));
  if (reaches.has("year_group")) {
    within.set("year_group", await ids(`${PUPILS} and pupil_year($1, m.person_id) in
      (select year_group from staff_year where school_id = $1 and person_id = $3)`, [schoolId, pupilIds, personId]));
  }
  if (reaches.has("own_classes")) {
    const rows = (await db.query(
      `select distinct p.person_id, lower(btrim(c.subject)) as subject from class_member me
         join class c on c.id = me.class_id and c.school_id = $2 and c.status = 'active'
         join class_member p on p.class_id = c.id and p.role = 'pupil' and p.status = 'active'
        where me.person_id = $1 and me.role <> 'pupil' and me.status = 'active' and p.person_id = any($3::uuid[])`,
      [personId, schoolId, pupilIds])).rows;
    within.set("own_classes", new Set(rows.map((r) => r.person_id)));
    for (const r of rows) {
      if (!taught.has(r.person_id)) taught.set(r.person_id, new Set());
      if (r.subject) taught.get(r.person_id).add(r.subject);
    }
  }
  if (reaches.has("self")) within.set("self", await ids(`${PUPILS} and m.person_id = $3`, [schoolId, pupilIds, personId]));
  if (reaches.has("children")) {
    // Nothing while the school has parent access switched off (GDPR rule 11).
    within.set("children", await ids(`${PUPILS} and parent_access_allowed(m.person_id)
      and exists (select 1 from school s where s.id = $1 and s.parent_access)
      and exists (select 1 from guardianship g where g.pupil_person_id = m.person_id and g.guardian_person_id = $3 and g.status = 'active')`, [schoolId, pupilIds, personId]));
  }
  return { within, taught };
}

/**
 * What the person may do, through the app, to each pupil's fields:
 * Map(pupilId -> Map(fieldKey -> Set(actions))). Pupils out of reach are
 * missing from the map. `grants` are the additional fields, if already read.
 */
export async function pupilAccess(db, { personId, schoolId, appCode, pupilIds, grants = null }) {
  const rules = await effectiveRules(db, { personId, schoolId, appCode });
  const extra = grants ?? await additionalGrants(db, { personId, schoolId, appCode });
  const byField = await groupsByField(db, schoolId);
  const { within, taught } = await reachable(db, { personId, schoolId, pupilIds, reaches: new Set([...rules, ...extra].map((r) => r.reach)) });
  const out = new Map();
  for (const id of pupilIds) {
    const rs = rules.filter((r) => within.get(r.reach)?.has(id));
    // A field for one subject reaches a teacher's pupils only in their classes for that subject.
    const xs = extra.filter((x) => within.get(x.reach)?.has(id)
      && (!x.subject || x.reach !== "own_classes" || taught.get(id)?.has(x.subject.trim().toLowerCase())));
    if (!rs.length && !xs.length) continue;
    const fields = new Map();
    for (const [field, groups] of byField) {
      const acts = new Set(rs.filter((r) => groups.has(r.group_key)).flatMap((r) => r.actions));
      if (acts.size) fields.set(field, acts);
    }
    for (const x of xs) fields.set(x.field, new Set([...(fields.get(x.field) ?? []), ...x.actions]));
    out.set(id, fields);
  }
  return out;
}

/** The additional fields a person can meet through an app, for labels: [{ key, label, kind, subject, secure }]. */
const fieldList = (grants) => [...new Map(grants.map((g) => [g.field, { key: g.field, label: g.label, kind: g.kind, subject: g.subject, secure: g.secure }])).values()];

/**
 * One pupil's row as the person may see it: every pupil field is kept, and
 * those they may not read become "restricted" (also listed in `restricted`).
 * Other keys (person_id, role) are left as they are.
 */
export function restrictRow(row, fieldKeys, allowed) {
  const out = { ...row };
  const restricted = [];
  for (const k of fieldKeys) {
    if (!(k in out)) continue;
    if (!allowed?.get(k)?.has("read")) {
      out[k] = RESTRICTED;
      restricted.push(k);
    }
  }
  return { ...out, restricted };
}

/** "Example" -> "E"; nothing -> null. */
export const initial = (familyName) => {
  const c = String(familyName ?? "").trim().charAt(0);
  return c ? c.toLocaleUpperCase("en") : null;
};
/** Pupil fields in display order first, then the rest (person_id, role, ...). */
const withFieldOrder = (row, keys) => {
  const out = {};
  for (const k of Object.keys(row)) if (!keys.includes(k)) out[k] = row[k];
  for (const k of keys) if (k in row) out[k] = row[k];
  return out;
};

const fromStored = (f, v) => (v == null ? null : f.kind === "yes_no" ? v === "true" : f.kind === "number" ? Number(v) : v);

function checkValue(f, value) {
  if (value === null) return;
  if (f.kind === "yes_no" && typeof value !== "boolean") throw fail(400, "bad_request", "value must be true, false or null");
  if (f.kind === "number" && !(typeof value === "number" && Number.isFinite(value) && Math.abs(value) < 1e9)) throw fail(400, "bad_request", "value must be a number or null");
  if (f.kind === "text" && (typeof value !== "string" || !value.trim() || value.length > 500)) throw fail(400, "bad_request", "value must be text (up to 500 characters) or null");
}

// Names are kept on the person, not in pupil_detail. The family name initial is
// worked out from the family name, so whoever may change the initial (it is in
// basic) may type a new family name, without being shown the old one.
const NAMES = { given_name: ["given_name"], family_name: ["family_name", "family_initial"] };
const can = (fields, keys, action) => keys.some((k) => fields?.get(k)?.has(action));

/**
 * Values of pupil_detail fields for the reachable pupils:
 * Map(pupilId -> { field: value }). Only values the person may read are
 * opened; the rest are left null (restrictRow marks them restricted).
 */
async function readDetails(db, { fields, access }) {
  const out = new Map();
  const ids = [...access.keys()];
  if (!fields.length || !ids.length) return out;
  const stored = (await db.query(`select person_id, field_key, value from pupil_detail where person_id = any($1::uuid[]) and field_key = any($2)`,
    [ids, fields.map((f) => f.key)])).rows;
  for (const id of ids) out.set(id, Object.fromEntries(fields.map((f) => [f.key, null])));
  for (const r of stored) {
    const f = fields.find((x) => x.key === r.field_key);
    if (!access.get(r.person_id)?.get(f.key)?.has("read")) continue;
    out.get(r.person_id)[f.key] = fromStored(f, f.encrypted ? open(r.value, { personId: r.person_id, field: f.key }) : r.value);
  }
  return out;
}

/**
 * Sets one of a pupil's fields through the rules: a name, a field UMS keeps
 * for every school (On Learning Support Plan) or one of the school's additional
 * fields. create when there is no value yet, update when there is, delete when
 * value is null. Only when the pupil's school is on. Encrypted fields are
 * sealed before saving. The audit row names the field and action, never the value.
 */
export async function setPupilField(db, { ctx, personId, field, value, auditDb = db, kc }) {
  const f = (await db.query(`select key, encrypted, kind, school_id from pupil_field where key = $1`, [field])).rows[0];
  if (!f || !(f.encrypted || NAMES[f.key])) throw fail(404, "not_found", "No such pupil field that can be set here");
  const off = await appOffAt(db, { ctx, personId });
  const at = (await db.query(
    `select m.school_id, s.access_rules, p.group_id, p.given_name, p.family_name
       from membership m join school s on s.id = m.school_id join person p on p.id = m.person_id
      where m.person_id = $1 and m.role = 'pupil' and m.status = 'active' and p.group_id = $2 and ($3::uuid is null or m.school_id = $3)
        and not m.school_id = any($4::uuid[])
      order by m.school_id`, [personId, ctx.grp, f.school_id, off.schools])).rows;
  if (!at.length && off.staff) throw appOff(ctx.aud);
  if (!at.length) throw fail(404, "not_found", "No such pupil");
  const on = at.filter((m) => m.access_rules === "on");
  if (!on.length) throw fail(409, "access_rules_off", "This field can only be set once the school's access rules are on");
  checkValue(f, value);
  const had = NAMES[f.key] ? Boolean(at[0][f.key])
    : (await db.query(`select 1 from pupil_detail where person_id = $1 and field_key = $2 for update`, [personId, f.key])).rowCount > 0;
  const action = value === null ? "delete" : had ? "update" : "create";
  let allowed = false;
  for (const m of on) {
    const access = await pupilAccess(db, { personId: ctx.sub, schoolId: m.school_id, appCode: ctx.aud, pupilIds: [personId] });
    if (can(access.get(personId), NAMES[f.key] ?? [f.key], action)) { allowed = true; break; }
  }
  const row = { actorAccount: ctx.acct, actorPerson: ctx.sub, via: ctx.aud, groupId: at[0].group_id, action: "pupil.field",
    targetType: "person", targetId: personId, after: { field: f.key, action } };
  if (!allowed) {
    // auditDb: outside the caller's transaction, so the refusal is kept when it rolls back.
    await audit(auditDb, { ...row, outcome: "refused" });
    throw fail(403, "forbidden", `The access rules don't let you ${action} this field for this pupil through this app`);
  }
  await requireWritable(db, at[0].group_id);
  if (NAMES[f.key]) {
    const v = value === null ? null : value.trim();
    if (v && v.length > 80) throw fail(400, "bad_request", "A name is at most 80 characters");
    await renamePerson(db, { personId, given: f.key === "given_name" ? v : at[0].given_name, family: f.key === "family_name" ? v : at[0].family_name, kc });
  } else if (value === null) {
    await db.query(`delete from pupil_detail where person_id = $1 and field_key = $2`, [personId, f.key]);
  } else {
    const stored = String(value);
    await db.query(
      `insert into pupil_detail (person_id, field_key, value, updated_by) values ($1,$2,$3,$4)
       on conflict (person_id, field_key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`,
      [personId, f.key, f.encrypted ? seal(stored, { personId, field: f.key }) : stored, ctx.sub]);
  }
  await audit(db, row);
  return { person_id: personId, field: f.key, action, value };
}

/**
 * May this person add pupils to a class (POST /v1/classes/:id/pupils)? Returns
 * the capacity that allows it, or throws 403. `capacity` is the answer from
 * before the rules (a teacher of the class, or a school admin), which still
 * decides while the school is off or in shadow. On: a rule that reaches the
 * class must let them create a first name, and a family name if one is sent.
 */
export async function requireAddPupils(db, { ctx, cls, capacity, withFamilyName, log = console.log }) {
  await requireAppFlow(db, "teacher", ctx.aud); // pupil cards
  const refuse = () => fail(403, "forbidden", "Only the class's teachers or a school admin can add pupils");
  const mode = await accessMode(db, cls.school_id);
  if (mode === "off" && !capacity) throw refuse();
  if (mode === "off") return capacity;
  const rules = await effectiveRules(db, { personId: ctx.sub, schoolId: cls.school_id, appCode: ctx.aud });
  const { rows: [me] } = await db.query(
    `select exists (select 1 from class_member where class_id = $1 and person_id = $2 and role <> 'pupil' and status = 'active') as own_classes,
            exists (select 1 from staff_year where school_id = $3 and person_id = $2 and year_group = $4) as year_group, true as school`,
    [cls.id, ctx.sub, cls.school_id, cls.year_group]);
  const groups = await groupsByField(db, cls.school_id);
  const may = (keys) => rules.find((r) => me[r.reach] && r.actions.includes("create") && keys.some((k) => groups.get(k)?.has(r.group_key)));
  const by = may(NAMES.given_name);
  const ok = by && (!withFamilyName || may(NAMES.family_name));
  if (mode === "shadow") {
    if (!capacity) throw refuse();
    if (!ok) log(`[access shadow] school=${cls.school_id} app=${ctx.aud} person=${ctx.sub} class=${cls.id} would_refuse=add_pupils`);
    return capacity;
  }
  if (!ok) throw fail(403, "forbidden", "The access rules don't let you add pupils to this class through this app");
  return capacity ?? `${by.role}:school:${cls.school_id}`;
}

/**
 * The pupil's schools that have the app off: { schools, all, staff }. all: they are at no other.
 * staff: the caller works at one of them, so may be told that the app is off there (src/appschools.js).
 */
async function appOffAt(db, { ctx, personId }) {
  if (ctx.aud === "ums") return { schools: [], all: false, staff: false };
  const at = (await db.query(
    `select distinct s.id, ${schoolShownSql("s", "$3")} as shown from membership m join school s on s.id = m.school_id
      where m.person_id = $1 and m.role = 'pupil' and m.status = 'active' and s.group_id = $2`, [personId, ctx.grp, ctx.aud])).rows;
  const schools = at.filter((s) => !s.shown).map((s) => s.id);
  let staff = false;
  for (const id of schools) staff ||= await staffAt(db, ctx.sub, id);
  return { schools, all: at.length > 0 && schools.length === at.length, staff };
}

/**
 * May this person reset a pupil's password or PIN? Returns the capacity, or
 * throws 403. Before the rules (off, shadow): a teacher of one of the pupil's
 * classes, or a school admin. On: a rule that lets them change (update) the
 * pupil's username field, which stands for the sign-in.
 */
export async function requireReset(db, { ctx, personId, what, log = console.log }) {
  if (!/^[0-9a-f-]{36}$/i.test(personId)) throw fail(404, "not_found", "No such pupil");
  // Only the schools that have the app on count.
  const off = await appOffAt(db, { ctx, personId });
  if (off.all) throw off.staff ? appOff(ctx.aud) : fail(403, "forbidden", `Only a teacher of one of the pupil's classes, or a school admin, can reset a ${what}`);
  const classes = (await db.query(
    `select c.*, s.access_rules from class_member cm join class c on c.id = cm.class_id join school s on s.id = c.school_id
      where cm.person_id = $1 and cm.role = 'pupil' and cm.status = 'active' and c.group_id = $2 and not s.id = any($3::uuid[])`, [personId, ctx.grp, off.schools])).rows;
  const schools = (await db.query(
    `select distinct s.id, s.access_rules from membership m join school s on s.id = m.school_id
      where m.person_id = $1 and m.role = 'pupil' and m.status = 'active' and s.group_id = $2 and s.access_rules <> 'off' and not s.id = any($3::uuid[])`, [personId, ctx.grp, off.schools])).rows;
  const older = (list) => list.map((c) => capacityForClass(ctx.caps ?? [], c)).find(Boolean);
  const byRules = async (schoolId) => (await pupilAccess(db, { personId: ctx.sub, schoolId, appCode: ctx.aud, pupilIds: [personId] })).get(personId)?.get("username")?.has("update");
  const before = older(classes.filter((c) => c.access_rules !== "on"));
  if (before) {
    for (const s of schools.filter((x) => x.access_rules === "shadow")) {
      if (!(await byRules(s.id))) log(`[access shadow] school=${s.id} app=${ctx.aud} person=${ctx.sub} pupil=${personId} would_refuse=reset_${what.toLowerCase()}`);
    }
    return before;
  }
  for (const s of schools.filter((x) => x.access_rules === "on")) {
    if (!(await byRules(s.id))) continue;
    const role = (await effectiveRules(db, { personId: ctx.sub, schoolId: s.id, appCode: ctx.aud })).find((r) => r.actions.includes("update"))?.role ?? "staff";
    return older(classes.filter((c) => c.school_id === s.id)) ?? `${role}:school:${s.id}`;
  }
  if (off.staff) throw appOff(ctx.aud);
  throw fail(403, "forbidden", schools.some((x) => x.access_rules === "on") ? `The access rules don't let you reset this pupil's ${what} through this app`
    : `Only a teacher of one of the pupil's classes, or a school admin, can reset a ${what}`);
}

/** Pupil details matching `where`, opened, for an export. */
async function openDetails(db, where, params) {
  const rows = (await db.query(
    `select d.person_id, d.field_key, f.label, f.kind, f.encrypted, d.value, d.updated_at
       from pupil_detail d join person p on p.id = d.person_id join pupil_field f on f.key = d.field_key
      where ${where} order by d.person_id, d.field_key`, params)).rows;
  return rows.map((r) => ({ person_id: r.person_id, field: r.field_key, label: r.label,
    value: fromStored(r, r.encrypted ? open(r.value, { personId: r.person_id, field: r.field_key }) : r.value), updated_at: r.updated_at }));
}

/** Every detail of every pupil in a school group, whoever may see it, for the school export. `only` (SQL, with $2 = one school) keeps it to that school. */
export const exportDetails = (db, groupId, only = null, schoolId = null) =>
  (only ? openDetails(db, `p.group_id = $1 and ${only}`, [groupId, schoolId]) : openDetails(db, "p.group_id = $1", [groupId]));

/** A pupil's own details that their school lets pupils see, for their own data export. */
export const ownDetails = (db, accountId) => openDetails(db,
  "p.account_id = $1 and exists (select 1 from pupil_field_role r where r.field_key = f.key and r.role = 'pupil')", [accountId]);

/** Pupils' rows with every value the person may see, everything else restricted. Pupils out of reach are left out. */
async function throughRules(db, { ctx, schoolId, rows }) {
  const who = { personId: ctx.sub, schoolId, appCode: ctx.aud };
  const grants = await additionalGrants(db, who);
  const own = fieldList(grants);
  const all = [...await pupilFields(db), ...own.map((f) => ({ ...f, encrypted: true }))];
  const keys = all.map((f) => f.key);
  const access = await pupilAccess(db, { ...who, pupilIds: rows.map((p) => p.person_id), grants });
  const details = await readDetails(db, { fields: all.filter((f) => f.encrypted), access });
  return { own, seen: new Map(rows.filter((m) => access.has(m.person_id)).map((m) => [m.person_id,
    restrictRow(withFieldOrder({ ...m, family_initial: initial(m.family_name), ...details.get(m.person_id) }, keys), keys, access.get(m.person_id))])) };
}

/**
 * One pupil's fields as the caller may see them, for GET /v1/persons/:id/fields:
 * staff, the pupil themselves and their linked parents. Only at a school whose
 * rules are on; 404 when the caller reaches nothing of this pupil.
 */
export async function onePupil(db, { ctx, personId }) {
  const off = await appOffAt(db, { ctx, personId });
  if (off.all && off.staff) throw appOff(ctx.aud);
  const at = (await db.query(
    `select m.school_id, s.access_rules, p.id as person_id, p.given_name, p.family_name, a.email, a.username, m.pupil_code
       from membership m join school s on s.id = m.school_id join person p on p.id = m.person_id join account a on a.id = p.account_id
      where m.person_id = $1 and p.group_id = $2 and m.role = 'pupil' and m.status = 'active' and p.status = 'active' and not m.school_id = any($3::uuid[]) order by m.school_id`, [personId, ctx.grp, off.schools])).rows;
  const on = at.filter((m) => m.access_rules === "on");
  if (at.length && !on.length) throw fail(409, "access_rules_off", "Pupils' fields can only be read here once the school's access rules are on");
  const schools = [];
  for (const { school_id, access_rules, ...row } of on) {
    let r;
    try {
      r = await throughRules(db, { ctx, schoolId: school_id, rows: [row] });
    } catch {
      throw fail(503, "access_check_failed", "UMS could not check the access rules, so it returns no pupil data");
    }
    const { person_id, restricted, ...fields } = r.seen.get(personId) ?? {};
    if (person_id) schools.push({ school_id, fields, restricted, additional_fields: r.own });
  }
  if (!schools.length) throw fail(404, "not_found", "No such pupil");
  return { person_id: personId, schools };
}

/**
 * Pupils waiting to be let into a class (GET /v1/classes/:id/join-requests), through the same rules as
 * the class's roster. They may have no active place at the school yet, so a rule reaches them as if they
 * were in this class. Everyone waiting stays in the list, or nobody could let them in; what the
 * person may not read is "restricted".
 */
export async function waitingThroughRules(db, { ctx, cls, rows, log = console.log }) {
  const schoolId = cls.school_id;
  const mode = await accessMode(db, schoolId);
  if (mode === "off") return { mode, rows };
  try {
    const who = (await db.query(
      `select exists (select 1 from class_member where class_id = $1 and person_id = $2 and role <> 'pupil' and status = 'active') as own_classes,
              exists (select 1 from staff_year where school_id = $3 and person_id = $2 and year_group = $4) as year_group, true as school`,
      [cls.id, ctx.sub, schoolId, cls.year_group])).rows[0];
    const rules = (await effectiveRules(db, { personId: ctx.sub, schoolId, appCode: ctx.aud })).filter((r) => who[r.reach]);
    const allowed = new Map([...await groupsByField(db, schoolId)].map(([field, groups]) =>
      [field, new Set(rules.filter((r) => groups.has(r.group_key)).flatMap((r) => r.actions))]));
    const seen = rows.map((r) => restrictRow({ ...r, family_initial: initial(r.family_name) }, ["given_name", "family_name", "family_initial"], allowed));
    if (mode === "on") return { mode, rows: seen };
    for (const r of seen) if (r.restricted.length) log(`[access shadow] school=${schoolId} app=${ctx.aud} person=${ctx.sub} pupil=${r.person_id} waiting would_restrict=${r.restricted.join(",")}`);
    return { mode, rows };
  } catch (e) {
    if (mode === "shadow") {
      log(`[access shadow] school=${schoolId} app=${ctx.aud} check failed: ${why(e)}`);
      return { mode, rows };
    }
    throw fail(503, "access_check_failed", "UMS could not check the access rules, so it returns no pupil data");
  }
}

/**
 * A class roster through the access rules. `members` are the roster rows
 * (pupils and staff); staff rows are unchanged. Returns the rows to send.
 * log: where shadow differences go (ids and field names only).
 */
export async function rosterThroughRules(db, { ctx, schoolId, members, log = console.log }) {
  const mode = await accessMode(db, schoolId);
  if (mode === "off") return { mode, members };
  const pupils = members.filter((m) => m.role === "pupil");
  try {
    if (mode === "on") {
      const { own, seen } = await throughRules(db, { ctx, schoolId, rows: pupils });
      return { mode, additional_fields: own, members: members.flatMap((m) => (m.role !== "pupil" ? [m] : seen.has(m.person_id) ? [seen.get(m.person_id)] : [])) };
    }
    // Shadow compares only the fields today's roster has.
    const keys = (await pupilFields(db)).map((f) => f.key);
    const access = await pupilAccess(db, { personId: ctx.sub, schoolId, appCode: ctx.aud, pupilIds: pupils.map((p) => p.person_id) });
    for (const m of pupils) {
      const fields = access.has(m.person_id) ? restrictRow(m, keys, access.get(m.person_id)).restricted : ["(whole pupil)"];
      if (fields.length) log(`[access shadow] school=${schoolId} app=${ctx.aud} person=${ctx.sub} pupil=${m.person_id} would_restrict=${fields.join(",")}`);
    }
    return { mode, members };
  } catch (e) {
    if (mode === "shadow") {
      log(`[access shadow] school=${schoolId} app=${ctx.aud} check failed: ${why(e)}`);
      return { mode, members };
    }
    throw fail(503, "access_check_failed", "UMS could not check the access rules, so it returns no pupil data");
  }
}

/**
 * For GET /v1/me/access: the person's rules at their schools through the
 * calling app, after the app's approval, as field -> actions per rule.
 */
export async function myAccess(db, { personId, appCode }) {
  const schools = (await db.query(
    `select distinct s.id, s.access_rules from membership m join school s on s.id = m.school_id
      where m.person_id = $1 and m.status = 'active'
     union
     select s.id, s.access_rules from guardianship g join membership m on m.person_id = g.pupil_person_id and m.role = 'pupil' and m.status = 'active'
       join school s on s.id = m.school_id where g.guardian_person_id = $1 and g.status = 'active' and s.parent_access
      order by 1`, [personId])).rows;
  const out = [];
  for (const s of schools) {
    const byGroup = new Map();
    for (const r of (await db.query(`select group_key, field_key from field_group_field where school_id = $1 order by field_key`, [s.id])).rows) {
      if (!byGroup.has(r.group_key)) byGroup.set(r.group_key, []);
      byGroup.get(r.group_key).push(r.field_key);
    }
    const rules = await effectiveRules(db, { personId, schoolId: s.id, appCode });
    const extra = await additionalGrants(db, { personId, schoolId: s.id, appCode });
    out.push({ school_id: s.id, mode: s.access_rules,
      additional_fields: extra.map(({ field, ...x }) => ({ key: field, ...x })),
      rules: rules.map((r) => ({ role: r.role, reach: r.reach, field_group: r.group_key, fields: byGroup.get(r.group_key) ?? [], actions: r.actions })) });
  }
  return out;
}

// --- reading and changing a school's settings (admin API, later the school admin pages) -------

const actionsList = (v, what) => {
  if (!Array.isArray(v) || !v.length || !v.every((a) => ACTIONS.includes(a))) throw fail(400, "bad_request", `${what}: actions must be a list of ${ACTIONS.join(", ")}`);
  return [...new Set(v)].sort((a, b) => ACTIONS.indexOf(a) - ACTIONS.indexOf(b));
};
const groupKey = (v, what) => {
  if (typeof v !== "string" || !KEY.test(v)) throw fail(400, "bad_request", `${what}: a field group key is lowercase letters, digits and _`);
  return v;
};

/** Everything about a school's access rules: mode, fields, groups, rules, and each app's request and approval. */
export async function schoolAccess(db, schoolId) {
  const mode = await accessMode(db, schoolId);
  const fields = await pupilFields(db);
  const groups = (await db.query(
    `select g.key, g.label, g.standard, coalesce(array_agg(f.field_key order by pf.position) filter (where f.field_key is not null), '{}') as fields
       from field_group g left join field_group_field f on f.school_id = g.school_id and f.group_key = g.key
       left join pupil_field pf on pf.key = f.field_key
      where g.school_id = $1 group by g.key, g.label, g.standard order by g.standard desc, g.key`, [schoolId])).rows;
  const grouped = new Set(groups.flatMap((g) => g.fields));
  const rules = (await db.query(
    `select r.role, school_role_label(r.school_id, r.role) as role_label, r.reach, r.group_key as field_group, r.actions
       from access_rule r where r.school_id = $1 order by r.role, r.reach, r.group_key`, [schoolId])).rows;
  const apps = (await db.query(
    `select a.code, a.name,
            coalesce((select json_agg(json_build_object('field_group', x.group_key, 'actions', x.actions) order by x.group_key) from app_scope x where x.app_code = a.code), '[]') as requested,
            coalesce((select json_agg(json_build_object('field_group', y.group_key, 'actions', y.actions, 'approved_at', y.approved_at) order by y.group_key)
                        from school_app_scope y where y.app_code = a.code and y.school_id = $1), '[]') as approved
       from app a
      where exists (select 1 from school_app sa where sa.school_id = $1 and sa.app_code = a.code and sa.enabled)
         or exists (select 1 from school_app_scope y where y.school_id = $1 and y.app_code = a.code)
      order by a.name`, [schoolId])).rows;
  return {
    school_id: schoolId, mode, fields: fields.map((f) => ({ ...f, in_no_group: !grouped.has(f.key) })), field_groups: groups, rules,
    apps: apps.map((a) => ({ ...a, waiting: a.requested.some((r) => {
      const ok = a.approved.find((p) => p.field_group === r.field_group);
      return !ok || r.actions.some((x) => !ok.actions.includes(x));
    }) })),
  };
}

export async function setAccessMode(db, { schoolId, mode, actor }) {
  if (!MODES.includes(mode)) throw fail(400, "bad_request", `mode must be one of ${MODES.join(", ")}`);
  const s = (await db.query(`select id, group_id, access_rules from school where id = $1 for update`, [schoolId])).rows[0];
  if (!s) throw fail(404, "not_found", "No such school");
  await db.query(`update school set access_rules = $2 where id = $1`, [schoolId, mode]);
  await audit(db, { ...auditActor(actor), groupId: s.group_id, action: "access.mode", targetType: "school", targetId: schoolId,
    before: { mode: s.access_rules }, after: { mode } });
  return { school_id: schoolId, mode };
}

/** Replaces all of a school's rules with `rules` ([{ role, reach, field_group, actions }]). */
export async function setAccessRules(db, { schoolId, rules, actor }) {
  if (!Array.isArray(rules)) throw fail(400, "bad_request", "rules must be a list");
  const s = (await db.query(`select id, group_id from school where id = $1 for update`, [schoolId])).rows[0];
  if (!s) throw fail(404, "not_found", "No such school");
  const roles = new Set((await db.query(`select role from school_role where school_id = $1`, [schoolId])).rows.map((r) => r.role));
  const groups = new Set((await db.query(`select key from field_group where school_id = $1`, [schoolId])).rows.map((r) => r.key));
  const clean = [];
  const seen = new Set();
  for (const [i, r] of rules.entries()) {
    const what = `rule ${i + 1}`;
    if (!roles.has(r?.role)) throw fail(400, "bad_request", `${what}: the school has no role ${r?.role}`);
    if (!REACHES.includes(r?.reach)) throw fail(400, "bad_request", `${what}: reach must be one of ${REACHES.join(", ")}`);
    if (r.role === "pupil") throw fail(400, "bad_request", `${what}: rules are for staff. Pupils and parents see only the additional fields you tick for them`);
    if (r.reach === "year_group" && r.role !== "year_leader") throw fail(400, "bad_request", `${what}: only year leaders have year groups`);
    if (r.field_group === ADDITIONAL) throw fail(400, "bad_request", `${what}: who sees an additional field is set on the field itself`);
    if (!groups.has(r?.field_group)) throw fail(400, "bad_request", `${what}: the school has no field group ${r?.field_group}`);
    const k = `${r.role}|${r.reach}|${r.field_group}`;
    if (seen.has(k)) throw fail(400, "bad_request", `${what}: the same role, reach and field group appear twice`);
    seen.add(k);
    clean.push({ role: r.role, reach: r.reach, field_group: r.field_group, actions: actionsList(r.actions, what) });
  }
  const before = (await db.query(`select role, reach, group_key as field_group, actions from access_rule where school_id = $1 order by role, reach, group_key`, [schoolId])).rows;
  await db.query(`delete from access_rule where school_id = $1`, [schoolId]);
  for (const r of clean) {
    await db.query(`insert into access_rule (school_id, role, reach, group_key, actions) values ($1,$2,$3,$4,$5)`, [schoolId, r.role, r.reach, r.field_group, r.actions]);
  }
  await audit(db, { ...auditActor(actor), groupId: s.group_id, action: "access.rules", targetType: "school", targetId: schoolId,
    before: { rules: before }, after: { rules: clean } });
  return { school_id: schoolId, rules: clean };
}

/** Changes some of a school's rules: change(rules) returns the new list. The school is locked first, so nobody else's change is lost. */
export async function changeAccessRules(db, { schoolId, change, actor }) {
  await db.query(`select 1 from school where id = $1 for update`, [schoolId]);
  const rules = (await db.query(`select role, reach, group_key as field_group, actions from access_rule where school_id = $1`, [schoolId])).rows;
  return setAccessRules(db, { schoolId, rules: change(rules), actor });
}

/** Adds an empty field group with a key made from its name. */
export async function addFieldGroup(db, { schoolId, label, actor }) {
  const name = String(label ?? "").replace(/\s+/g, " ").trim();
  if (!name) throw fail(400, "bad_request", "Give the group a name");
  await db.query(`select 1 from school where id = $1 for update`, [schoolId]);
  const have = (await db.query(`select key, label from field_group where school_id = $1`, [schoolId])).rows;
  if (have.some((g) => g.label.toLowerCase() === name.toLowerCase())) throw fail(409, "group_name_taken", `There is already a group called ${name}`);
  const base = `g_${name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 30) || "group"}`;
  let key = base;
  for (let i = 2; have.some((g) => g.key === key); i++) key = `${base}_${i}`;
  return setFieldGroup(db, { schoolId, key, label: name, fields: [], actor });
}

/** Creates or changes one of a school's field groups. Standard groups keep their key; their fields can change. */
export async function setFieldGroup(db, { schoolId, key, label, fields, actor }) {
  key = groupKey(key, "field group");
  if (key === ADDITIONAL) throw fail(400, "bad_request", "Additional fields are added and changed on their own, not in a field group");
  const s = (await db.query(`select id, group_id from school where id = $1 for update`, [schoolId])).rows[0];
  if (!s) throw fail(404, "not_found", "No such school");
  const known = new Set((await pupilFields(db)).map((f) => f.key));
  if (!Array.isArray(fields) || !fields.every((f) => known.has(f))) throw fail(400, "bad_request", "fields must be a list of pupil field keys");
  if (key === "sensitive") {
    const plain = (await db.query(`select key from pupil_field where key = any($1) and not encrypted`, [fields])).rows.map((r) => r.key);
    if (plain.length) throw fail(400, "bad_request", `Only encrypted fields can be sensitive; not encrypted: ${plain.join(", ")}`);
  }
  const old = (await db.query(`select label from field_group where school_id = $1 and key = $2`, [schoolId, key])).rows[0];
  const name = typeof label === "string" && label.trim() ? label.trim() : old?.label;
  if (!name || name.length > 60) throw fail(400, "bad_request", "label is 1 to 60 characters");
  const before = old ? (await db.query(`select array_agg(field_key order by field_key) as f from field_group_field where school_id = $1 and group_key = $2`, [schoolId, key])).rows[0].f ?? [] : null;
  await db.query(`insert into field_group (school_id, key, label) values ($1,$2,$3) on conflict (school_id, key) do update set label = excluded.label`, [schoolId, key, name]);
  await db.query(`delete from field_group_field where school_id = $1 and group_key = $2`, [schoolId, key]);
  for (const f of new Set(fields)) await db.query(`insert into field_group_field (school_id, group_key, field_key) values ($1,$2,$3)`, [schoolId, key, f]);
  const after = [...new Set(fields)].sort();
  await audit(db, { ...auditActor(actor), groupId: s.group_id, action: "access.field_group", targetType: "school", targetId: schoolId,
    before: old ? { key, label: old.label, fields: before } : null, after: { key, label: name, fields: after } });
  return { school_id: schoolId, key, label: name, fields: after };
}

/** Removes a school's own field group (and the rules and app approvals naming it). Standard groups stay. */
export async function removeFieldGroup(db, { schoolId, key, actor }) {
  const s = (await db.query(`select id, group_id from school where id = $1 for update`, [schoolId])).rows[0];
  if (!s) throw fail(404, "not_found", "No such school");
  const g = (await db.query(`select * from field_group where school_id = $1 and key = $2`, [schoolId, key])).rows[0];
  if (!g) throw fail(404, "not_found", "No such field group");
  if (g.standard) throw fail(409, "bad_state", "Standard field groups can't be removed; empty it instead");
  await db.query(`delete from field_group where school_id = $1 and key = $2`, [schoolId, key]);
  await audit(db, { ...auditActor(actor), groupId: s.group_id, action: "access.field_group.remove", targetType: "school", targetId: schoolId,
    before: { key, label: g.label }, after: null });
  return { school_id: schoolId, removed: key };
}

/** What an app asks for: replaces its whole request ([{ field_group, actions }]). Approvals stay as they were. */
export async function setAppScopes(db, { appCode, scopes, actor }) {
  const a = (await db.query(`select code from app where code = $1`, [appCode])).rows[0];
  if (!a) throw fail(404, "not_found", "No such app");
  if (!Array.isArray(scopes)) throw fail(400, "bad_request", "scopes must be a list");
  const clean = new Map();
  for (const [i, x] of scopes.entries()) {
    const k = groupKey(x?.field_group, `scope ${i + 1}`);
    if (clean.has(k)) throw fail(400, "bad_request", `scope ${i + 1}: ${k} appears twice`);
    clean.set(k, actionsList(x.actions, `scope ${i + 1}`));
  }
  const before = (await db.query(`select group_key as field_group, actions from app_scope where app_code = $1 order by group_key`, [appCode])).rows;
  await db.query(`delete from app_scope where app_code = $1`, [appCode]);
  for (const [k, acts] of clean) await db.query(`insert into app_scope (app_code, group_key, actions) values ($1,$2,$3)`, [appCode, k, acts]);
  const after = [...clean].map(([field_group, actions]) => ({ field_group, actions }));
  await audit(db, { ...auditActor(actor), action: "access.app_scopes", targetType: "app", before: { app: appCode, scopes: before }, after: { app: appCode, scopes: after } });
  return { app: appCode, scopes: after };
}

/**
 * A school approves scopes for an app: replaces the school's approval for it
 * ([{ field_group, actions }]). Never more than the app asked for.
 */
export async function approveAppScopes(db, { schoolId, appCode, scopes, actor }) {
  const s = (await db.query(`select id, group_id from school where id = $1 for update`, [schoolId])).rows[0];
  if (!s) throw fail(404, "not_found", "No such school");
  if (!(await db.query(`select 1 from app where code = $1`, [appCode])).rowCount) throw fail(404, "not_found", "No such app");
  if (!Array.isArray(scopes)) throw fail(400, "bad_request", "scopes must be a list");
  const asked = new Map((await db.query(`select group_key, actions from app_scope where app_code = $1`, [appCode])).rows.map((r) => [r.group_key, r.actions]));
  const groups = new Set((await db.query(`select key from field_group where school_id = $1`, [schoolId])).rows.map((r) => r.key));
  const clean = new Map();
  for (const [i, x] of scopes.entries()) {
    const k = groupKey(x?.field_group, `scope ${i + 1}`);
    const acts = actionsList(x.actions, `scope ${i + 1}`);
    if (!groups.has(k)) throw fail(400, "bad_request", `scope ${i + 1}: the school has no field group ${k}`);
    if (!asked.has(k) || acts.some((y) => !asked.get(k).includes(y))) throw fail(400, "bad_request", `scope ${i + 1}: the app has not asked for ${acts.join(", ")} on ${k}`);
    if (clean.has(k)) throw fail(400, "bad_request", `scope ${i + 1}: ${k} appears twice`);
    clean.set(k, acts);
  }
  const before = (await db.query(`select group_key as field_group, actions from school_app_scope where school_id = $1 and app_code = $2 order by group_key`, [schoolId, appCode])).rows;
  await db.query(`delete from school_app_scope where school_id = $1 and app_code = $2`, [schoolId, appCode]);
  for (const [k, acts] of clean) {
    await db.query(`insert into school_app_scope (school_id, app_code, group_key, actions, approved_by_account) values ($1,$2,$3,$4,$5)`,
      [schoolId, appCode, k, acts, actor?.accountId ?? null]);
  }
  const after = [...clean].map(([field_group, actions]) => ({ field_group, actions }));
  await audit(db, { ...auditActor(actor), groupId: s.group_id, action: "access.app_approval", targetType: "school", targetId: schoolId,
    before: { app: appCode, scopes: before }, after: { app: appCode, scopes: after } });
  return { school_id: schoolId, app: appCode, approved: after };
}

const auditActor = (a = {}) => ({ actorAccount: a.accountId ?? null, actorPerson: a.personId ?? null, capacity: a.capacity ?? null, via: a.via ?? null });
