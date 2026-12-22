// A school's additional pupil fields (Leroy, Dec 20-22 2026; migration 040).
//
// Only a school admin adds one, and says why the school needs it (GDPR data
// minimisation) and which roles can see it and change it. Which pupils that is
// about follows from the role (fieldReach in src/access.js). A field can belong
// to one subject: then a teacher reaches it only for pupils in their classes
// for that subject. A secure field also needs each app to be approved for the
// sensitive group. Every value is encrypted, and goes when the field is removed.
import { randomBytes } from "node:crypto";
import { audit } from "./people.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
export const FIELD_KINDS = { text: "Text", number: "Number", yes_no: "Yes or no" };
/** Roles that can only see additional fields, never change them. */
export const READ_ONLY_ROLES = ["pupil", "guardian"];
export const MAX_FIELDS = 40;

const clean = (v) => String(v ?? "").replace(/\s+/g, " ").trim();

/** The school's additional fields, with the roles that may see (all listed) and change (write) each. */
export async function additionalFields(db, schoolId) {
  return (await db.query(
    `select f.key, f.label, f.kind, f.subject, f.secure, f.purpose,
            coalesce((select json_agg(json_build_object('role', r.role, 'write', r.can_write) order by r.role) from pupil_field_role r where r.field_key = f.key), '[]') as roles
       from pupil_field f where f.school_id = $1 order by f.position, lower(f.label)`, [schoolId])).rows;
}

/** The roles a field can be opened to: the staff roles in use, pupils and parents. */
export async function fieldRoles(db, schoolId) {
  const rows = (await db.query(
    `select role, school_role_label(school_id, role) as label from school_role where school_id = $1 and archived_at is null
      order by array_position(array['school_admin','teacher','year_leader','technician','librarian'], role), added_at, role`, [schoolId])).rows;
  const staff = rows.filter((r) => r.role !== "pupil");
  return [...staff, ...rows.filter((r) => r.role === "pupil"), { role: "guardian", label: "Parent" }]
    .map((r) => ({ ...r, read_only: READ_ONLY_ROLES.includes(r.role) }));
}

/** The subjects of the school's active classes. */
export async function schoolSubjects(db, schoolId) {
  return (await db.query(
    `select min(btrim(subject)) as subject from class where school_id = $1 and status = 'active' and btrim(coalesce(subject, '')) <> ''
      group by lower(btrim(subject)) order by 1`, [schoolId])).rows.map((r) => r.subject);
}

const lockSchool = async (db, schoolId) => {
  const s = (await db.query(`select id, group_id from school where id = $1 and not is_personal for update`, [schoolId])).rows[0];
  if (!s) throw fail(404, "not_found", "No such school");
  return s;
};
const own = async (db, schoolId, key) => {
  const f = (await db.query(`select key, label, kind, subject, secure, purpose from pupil_field where school_id = $1 and key = $2`, [schoolId, key])).rows[0];
  if (!f) throw fail(404, "not_found", "No such additional field");
  return f;
};
const audited = (db, s, actor, action, before, after) => audit(db, {
  actorAccount: actor.accountId ?? null, actorPerson: actor.personId ?? null, capacity: actor.capacity ?? null, via: actor.via ?? null,
  groupId: s.group_id, action, targetType: "school", targetId: s.id, before, after });

async function checkedDetails(db, schoolId, { label, purpose, subject }, old = null) {
  const out = { label: clean(label), purpose: clean(purpose), subject: clean(subject) || null };
  if (!out.label || out.label.length > 60) throw fail(400, "bad_request", "Give the field a name of 1 to 60 characters");
  if (!out.purpose || out.purpose.length > 200) throw fail(400, "bad_request", "Say why the school needs this field (up to 200 characters)");
  const taken = (await db.query(`select 1 from pupil_field where (school_id is null or school_id = $1) and lower(label) = lower($2) and key <> $3`,
    [schoolId, out.label, old?.key ?? ""])).rowCount;
  if (taken) throw fail(409, "field_name_taken", `There is already a field called ${out.label}`);
  if (out.subject && out.subject !== old?.subject && !(await schoolSubjects(db, schoolId)).some((x) => x.toLowerCase() === out.subject.toLowerCase())) {
    throw fail(400, "bad_request", `No class at the school has the subject ${out.subject}`);
  }
  return out;
}

/** Checks who may see and change a field, keeping what an archived role had (it isn't on the page). */
async function checkedRoles(db, schoolId, roles, key = null) {
  const out = [];
  const offered = await fieldRoles(db, schoolId);
  const kept = key ? (await db.query(`select role, can_write as write from pupil_field_role where field_key = $1`, [key])).rows
    .filter((r) => !offered.some((o) => o.role === r.role)) : [];
  for (const r of Array.isArray(roles) ? roles : []) {
    const o = offered.find((x) => x.role === r?.role);
    if (!o) throw fail(400, "bad_request", `The school has no role ${r?.role}`);
    if (r.write && o.read_only) throw fail(400, "bad_request", `${o.label}: can only see a field, not change it`);
    if (!out.some((x) => x.role === r.role)) out.push({ role: r.role, write: Boolean(r.write) });
  }
  return [...out, ...kept];
}

async function saveRoles(db, key, roles) {
  await db.query(`delete from pupil_field_role where field_key = $1`, [key]);
  for (const r of roles) await db.query(`insert into pupil_field_role (field_key, role, can_write) values ($1,$2,$3)`, [key, r.role, r.write]);
}

/** Adds a field. roles: [{ role, write }], each of which can see it, and change it when write is true. */
export async function addPupilField(db, { schoolId, label, kind, purpose, subject, secure = false, roles, actor = {} }) {
  const s = await lockSchool(db, schoolId);
  if (!Object.hasOwn(FIELD_KINDS, kind)) throw fail(400, "bad_request", `kind must be one of ${Object.keys(FIELD_KINDS).join(", ")}`);
  const v = { ...await checkedDetails(db, schoolId, { label, purpose, subject }), secure: Boolean(secure), roles: await checkedRoles(db, schoolId, roles) };
  const n = (await db.query(`select count(*)::int as n from pupil_field where school_id = $1`, [schoolId])).rows[0].n;
  if (n >= MAX_FIELDS) throw fail(409, "too_many_fields", `A school can have ${MAX_FIELDS} additional fields. Remove one first`);
  const key = `own_${randomBytes(6).toString("hex")}`;
  await db.query(`insert into pupil_field (key, label, position, encrypted, kind, school_id, subject, purpose, secure, created_by) values ($1,$2,100,true,$3,$4,$5,$6,$7,$8)`,
    [key, v.label, kind, schoolId, v.subject, v.purpose, v.secure, actor.personId ?? null]);
  await saveRoles(db, key, v.roles);
  await audited(db, s, actor, "access.field.add", null, { key, kind, ...v });
  return { key, kind, ...v };
}

/** Changes a field's name, reason and subject. Its kind and whether it is secure stay as they were made. */
export async function changePupilField(db, { schoolId, key, label, purpose, subject, actor = {} }) {
  const s = await lockSchool(db, schoolId);
  const f = await own(db, schoolId, key);
  const v = await checkedDetails(db, schoolId, { label, purpose, subject }, f);
  await db.query(`update pupil_field set label = $2, purpose = $3, subject = $4 where key = $1`, [key, v.label, v.purpose, v.subject]);
  await audited(db, s, actor, "access.field.change", f, { ...f, ...v });
  return { ...f, ...v };
}

/** Saves the matrix: matrix[field key] = [{ role, write }], a role left out has no access. Fields left out stay as they are. */
export async function setFieldMatrix(db, { schoolId, matrix, actor = {} }) {
  const s = await lockSchool(db, schoolId);
  const flat = (roles) => JSON.stringify(roles.map((r) => `${r.role}:${r.write}`).sort());
  const now = await additionalFields(db, schoolId);
  const changed = [];
  for (const [key, want] of Object.entries(matrix)) {
    const f = now.find((x) => x.key === key);
    if (!f) throw fail(404, "not_found", "No such additional field");
    const roles = await checkedRoles(db, schoolId, want, key);
    if (flat(roles) === flat(f.roles)) continue;
    await saveRoles(db, key, roles);
    await audited(db, s, actor, "access.field.roles", { key, roles: f.roles }, { key, roles });
    changed.push(key);
  }
  return { changed };
}

/** What removing a field would delete: { key, label, pupils }. */
export async function removePreview(db, { schoolId, key }) {
  const f = await own(db, schoolId, key);
  return { key, label: f.label, pupils: (await db.query(`select count(*)::int as n from pupil_detail where field_key = $1`, [key])).rows[0].n };
}

/** Removes a field and every pupil's value of it. */
export async function removePupilField(db, { schoolId, key, actor = {} }) {
  const s = await lockSchool(db, schoolId);
  const p = await removePreview(db, { schoolId, key });
  await db.query(`delete from pupil_field where school_id = $1 and key = $2`, [schoolId, key]);
  await audited(db, s, actor, "access.field.remove", { key, label: p.label }, { removed_values: p.pupils });
  return p;
}
