// Roles per school (Leroy, Dec 14-15 2026; migrations/023_school_roles.sql).
//
// Each school has its own list of roles: the standard ones, which every
// school starts with, plus any the school adds. At school level a role can be
// added, renamed, archived and restored:
//   - an added role has the key custom_<name>; it is a staff role with no
//     classes (like a technician), in the token as { r: key, school, name };
//   - renaming changes only the name people see; the key, and so the token's
//     `r` and what apps do with it, stays the same;
//   - archiving ends every live membership in that role at the school (Leroy,
//     Dec 14: "if a role is removed from the list, it is removed from users
//     that have it"), takes those people out of the classes it gave them, and
//     withdraws open invitations for it. Restoring gives it back to no one.
//   - school_admin can't be archived.
// What the standard roles mean is unchanged: staff = role <> 'pupil'.
import { audit } from "./people.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/** The standard roles, in the order pages show them. */
export const SCHOOL_ROLES = ["school_admin", "teacher", "year_leader", "technician", "librarian", "pupil"];
export const ROLE_LABEL = { school_admin: "School admin", teacher: "Teacher", year_leader: "Year leader", technician: "Technician", librarian: "Librarian", pupil: "Pupil" };
/** Roles a school can't archive. */
export const ALWAYS_ON = ["school_admin"];
const LIVE = ["pending", "invited", "active", "suspended"];
const CUSTOM = /^custom_[a-z0-9_]{1,40}$/;

/** True for a standard role key or a school's own one (custom_...). */
export const isRoleKey = (r) => SCHOOL_ROLES.includes(r) || CUSTOM.test(String(r ?? ""));
/** "a teacher", "an exams officer". */
export const withArticle = (label) => `${/^[aeiou]/i.test(label) ? "an" : "a"} ${label.toLowerCase()}`;
const order = (a, b) => (SCHOOL_ROLES.indexOf(a.role) + 1 || 99) - (SCHOOL_ROLES.indexOf(b.role) + 1 || 99) || a.added_at - b.added_at;

/**
 * Every role the school has, archived ones too, standard ones first:
 * [{ role, label, own_label, standard, archived, archived_at, always_on, staff, active_members }]
 */
export async function schoolRoleList(db, schoolId) {
  const rows = (await db.query(
    `select r.role, r.label as own_label, r.archived_at, r.added_at, school_role_label(r.school_id, r.role) as label,
            (select count(*) from membership m where m.school_id = r.school_id and m.role = r.role and m.status = 'active')::int as active_members
       from school_role r where r.school_id = $1`, [schoolId])).rows;
  return rows.sort(order).map((r) => ({
    role: r.role, label: r.label, own_label: r.own_label, standard: SCHOOL_ROLES.includes(r.role), archived: !!r.archived_at,
    archived_at: r.archived_at, always_on: ALWAYS_ON.includes(r.role), staff: r.role !== "pupil", active_members: r.active_members,
  }));
}

/** The roles a school uses now (not archived), in list order. */
export async function schoolRoles(db, schoolId) {
  return (await schoolRoleList(db, schoolId)).filter((r) => !r.archived).map((r) => r.role);
}

/** { role key: the name this school shows }, archived roles included. */
export async function roleLabels(db, schoolId) {
  return Object.fromEntries((await schoolRoleList(db, schoolId)).map((r) => [r.role, r.label]));
}

/** Throws 400 role_not_used when the school doesn't use this role. */
export async function requireSchoolRole(db, schoolId, role) {
  const ok = (await db.query(`select 1 from school_role where school_id = $1 and role = $2 and archived_at is null`, [schoolId, role])).rowCount;
  if (!ok) {
    const label = (await db.query(`select school_role_label($1, $2) as l`, [schoolId, role])).rows[0].l;
    throw fail(400, "role_not_used", `This school doesn't use the ${label.toLowerCase()} role`);
  }
}

async function lockSchool(db, schoolId) {
  const s = (await db.query(`select id, group_id, name from school where id = $1 and not is_personal for update`, [schoolId])).rows[0];
  if (!s) throw fail(404, "not_found", "No such school");
  return s;
}

const cleanLabel = (label) => String(label ?? "").replace(/\s+/g, " ").trim();

/** Refuses a name another role at the school (in use or archived) already shows. */
async function refuseClash(db, schoolId, label, exceptRole = null) {
  const clash = (await schoolRoleList(db, schoolId)).find((r) => r.role !== exceptRole && r.label.toLowerCase() === label.toLowerCase());
  if (clash) throw fail(409, "role_name_taken", `This school already has a role called ${clash.label}${clash.archived ? " (archived: restore it instead)" : ""}`);
}

const audited = (db, s, actor, action, before, after) => audit(db, {
  actorAccount: actor.accountId ?? null, actorPerson: actor.personId ?? null, capacity: actor.capacity ?? null, via: actor.via ?? null,
  groupId: s.group_id, action, targetType: "school", targetId: s.id, before, after });

/** Adds a role of the school's own: staff, no classes. Returns the new role. */
export async function addSchoolRole(db, { schoolId, label, actor = {} }) {
  const s = await lockSchool(db, schoolId);
  const name = cleanLabel(label);
  if (name.length < 1 || name.length > 60) throw fail(400, "bad_request", "Give the role a name of 1 to 60 characters");
  await refuseClash(db, schoolId, name);
  const slug = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32) || "role";
  let key = `custom_${slug}`;
  for (let i = 2; (await db.query(`select 1 from school_role where school_id = $1 and role = $2`, [schoolId, key])).rowCount; i++) key = `custom_${slug}_${i}`;
  await db.query(`insert into school_role (school_id, role, label) values ($1,$2,$3)`, [schoolId, key, name]);
  await audited(db, s, actor, "school.role.add", null, { role: key, label: name });
  return { school_id: schoolId, role: key, label: name };
}

/** Renames a role at the school. A blank name puts a standard role back to its standard name. */
export async function renameSchoolRole(db, { schoolId, role, label, actor = {} }) {
  const s = await lockSchool(db, schoolId);
  const before = (await db.query(`select label from school_role where school_id = $1 and role = $2`, [schoolId, role])).rows[0];
  if (!before) throw fail(404, "not_found", "This school has no such role");
  let name = cleanLabel(label);
  if (!name && !SCHOOL_ROLES.includes(role)) throw fail(400, "bad_request", "Give the role a name");
  if (name.length > 60) throw fail(400, "bad_request", "A role name is at most 60 characters");
  if (name && SCHOOL_ROLES.includes(role) && name === ROLE_LABEL[role]) name = "";
  const shown = name || ROLE_LABEL[role];
  await refuseClash(db, schoolId, shown, role);
  await db.query(`update school_role set label = $3 where school_id = $1 and role = $2`, [schoolId, role, name || null]);
  if ((before.label ?? null) !== (name || null)) await audited(db, s, actor, "school.role.rename", { role, label: before.label }, { role, label: name || null });
  return { school_id: schoolId, role, label: shown };
}

function checkList(roles, all) {
  if (!Array.isArray(roles) || !roles.every((r) => typeof r === "string")) throw fail(400, "bad_request", "roles must be a list of role keys");
  const bad = roles.filter((r) => !all.includes(r));
  if (bad.length) throw fail(400, "bad_role", `This school has no role ${bad[0]}: its roles are ${all.join(", ")}`);
  return all.filter((r) => roles.includes(r) || ALWAYS_ON.includes(r));
}

/**
 * What saving this list of roles in use would change, without changing
 * anything: which roles are restored and archived, and for each role archived
 * how many memberships end and how many open invitations are withdrawn.
 */
export async function schoolRolesPreview(db, schoolId, roles) {
  const s = (await db.query(`select id, group_id, name from school where id = $1 and not is_personal`, [schoolId])).rows[0];
  if (!s) throw fail(404, "not_found", "No such school");
  const list = await schoolRoleList(db, schoolId);
  const label = Object.fromEntries(list.map((r) => [r.role, r.label]));
  const want = checkList(roles, list.map((r) => r.role));
  const now = list.filter((r) => !r.archived).map((r) => r.role);
  const removed = now.filter((r) => !want.includes(r));
  const added = want.filter((r) => !now.includes(r));
  const ending = removed.length ? (await db.query(
    `select role, count(*)::int as n, count(*) filter (where status = 'active')::int as active
       from membership where school_id = $1 and role = any($2) and status = any($3) group by role`, [schoolId, removed, LIVE])).rows : [];
  const invites = removed.length ? (await db.query(
    `select role, count(*)::int as n from invitation
      where school_id = $1 and role = any($2) and accepted_at is null and revoked_at is null and expires_at > now() group by role`, [schoolId, removed])).rows : [];
  const by = (rows, r, k = "n") => rows.find((x) => x.role === r)?.[k] ?? 0;
  return {
    school: s, roles: want, before: now, added, removed, labels: label,
    ends: removed.map((r) => ({ role: r, label: label[r], memberships: by(ending, r), active: by(ending, r, "active"), invitations: by(invites, r) })),
  };
}

/**
 * Saves which of the school's roles are in use: roles left out are archived
 * (their memberships, class places and open invitations end), roles put back
 * are restored. actor = { accountId, personId, capacity, via }.
 */
export async function setSchoolRoles(db, { schoolId, roles, actor = {} }) {
  await lockSchool(db, schoolId);
  const p = await schoolRolesPreview(db, schoolId, roles);
  const { removed, added } = p;
  let ended = 0, classPlaces = 0, invitations = 0;
  if (removed.length) {
    const gone = (await db.query(
      `update membership set status = 'left', ended_at = now(), suspended_with_school = false
        where school_id = $1 and role = any($2) and status = any($3) returning person_id, role`, [schoolId, removed, LIVE])).rows;
    ended = gone.length;
    // Pupils leave their classes. Teachers leave the classes they teach unless
    // they still have a role here that teaches (a school admin).
    const pupils = gone.filter((g) => g.role === "pupil").map((g) => g.person_id);
    const teachers = gone.filter((g) => g.role === "teacher").map((g) => g.person_id);
    if (pupils.length) classPlaces += (await db.query(
      `update class_member cm set status = 'left', left_at = now() from class c
        where cm.class_id = c.id and c.school_id = $1 and cm.person_id = any($2) and cm.role = 'pupil' and cm.status <> 'left'`, [schoolId, pupils])).rowCount;
    if (teachers.length) classPlaces += (await db.query(
      `update class_member cm set status = 'left', left_at = now() from class c
        where cm.class_id = c.id and c.school_id = $1 and cm.person_id = any($2) and cm.role = 'teacher' and cm.status <> 'left'
          and not exists (select 1 from membership m where m.person_id = cm.person_id and m.school_id = $1
                           and m.role in ('teacher','school_admin') and m.status = any($3))`, [schoolId, teachers, LIVE])).rowCount;
    invitations = (await db.query(
      `update invitation set revoked_at = now() where school_id = $1 and role = any($2) and accepted_at is null and revoked_at is null`,
      [schoolId, removed])).rowCount;
    await db.query(`update school_role set archived_at = now() where school_id = $1 and role = any($2)`, [schoolId, removed]);
  }
  if (added.length) await db.query(`update school_role set archived_at = null where school_id = $1 and role = any($2)`, [schoolId, added]);
  const result = { school_id: schoolId, roles: p.roles, restored: added, archived: removed, added, removed,
    memberships_ended: ended, class_places_ended: classPlaces, invitations_withdrawn: invitations };
  if (added.length || removed.length) {
    await audited(db, p.school, actor, "school.roles.set", { roles: p.before },
      { roles: p.roles, archived: removed, restored: added, memberships_ended: ended, class_places_ended: classPlaces, invitations_withdrawn: invitations });
  }
  return result;
}

/** Archives one role (see setSchoolRoles). */
export async function archiveSchoolRole(db, { schoolId, role, actor = {} }) {
  return setSchoolRoles(db, { schoolId, roles: (await schoolRoles(db, schoolId)).filter((r) => r !== role), actor });
}

/** Restores one archived role. It comes back with no one in it. */
export async function restoreSchoolRole(db, { schoolId, role, actor = {} }) {
  return setSchoolRoles(db, { schoolId, roles: [...await schoolRoles(db, schoolId), role], actor });
}

/**
 * Makes `to` (a test school) have the same roles as `from`: its own roles
 * with the same keys and names, the same ones archived (memberships end as
 * they would anywhere).
 */
export async function copySchoolRoles(db, { from, to, actor = {} }) {
  const src = await schoolRoleList(db, from);
  for (const r of src) {
    await db.query(`insert into school_role (school_id, role, label) values ($1,$2,$3)
                    on conflict (school_id, role) do update set label = excluded.label`, [to, r.role, r.own_label]);
  }
  // Roles only the test school has are archived, like any role left off the list.
  return setSchoolRoles(db, { schoolId: to, roles: src.filter((r) => !r.archived).map((r) => r.role), actor });
}

/** Plain words for a preview: what will happen when the change is saved. */
export function previewLines(p) {
  const lines = [];
  if (p.added.length) lines.push(`Restore: ${p.added.map((r) => p.labels[r]).join(", ")}.`);
  for (const e of p.ends) {
    const parts = [];
    if (e.memberships) parts.push(`${e.memberships} ${e.memberships === 1 ? "person loses" : "people lose"} it (${e.active} active)`);
    if (e.invitations) parts.push(`${e.invitations} open invitation${e.invitations === 1 ? " is" : "s are"} withdrawn`);
    lines.push(`Archive ${e.label}: ${parts.length ? parts.join(", ") : "no one has it"}.`);
  }
  if (p.removed.length) lines.push("Anyone who loses a role is taken out of the classes it gave them. Their login and their other roles stay. Restoring the role later does not give it back.");
  return lines;
}
