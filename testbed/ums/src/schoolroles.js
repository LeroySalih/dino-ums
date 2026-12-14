// Roles per school (Leroy, Dec 14 2026; migrations/023_school_roles.sql).
//
// Each school has its own list of the school roles it uses. Every school
// starts with all of them. school_admin always stays on. Taking a role off
// the list ends every live membership in that role at the school (Leroy, Dec
// 14: "if a role is removed from the list, it is removed from users that have
// it"), takes those people out of the classes that role put them in, and
// withdraws open invitations in that role. Putting a role back changes no one.
// Role meanings are unchanged: staff = role <> 'pupil', caps as before.
import { audit } from "./people.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/** Every school role, in the order pages show them. */
export const SCHOOL_ROLES = ["school_admin", "teacher", "technician", "librarian", "pupil"];
export const ROLE_LABEL = { school_admin: "School admin", teacher: "Teacher", technician: "Technician", librarian: "Librarian", pupil: "Pupil" };
/** Roles a school can't switch off. */
export const ALWAYS_ON = ["school_admin"];
const LIVE = ["pending", "invited", "active", "suspended"];

/** The roles a school uses, in SCHOOL_ROLES order. */
export async function schoolRoles(db, schoolId) {
  const on = new Set((await db.query(`select role from school_role where school_id = $1`, [schoolId])).rows.map((r) => r.role));
  return SCHOOL_ROLES.filter((r) => on.has(r));
}

/** Throws 400 role_not_used when the school doesn't use this role. */
export async function requireSchoolRole(db, schoolId, role) {
  const ok = (await db.query(`select 1 from school_role where school_id = $1 and role = $2`, [schoolId, role])).rowCount;
  if (!ok) throw fail(400, "role_not_used", `This school doesn't use the ${(ROLE_LABEL[role] ?? role).toLowerCase()} role`);
}

function checkList(roles) {
  if (!Array.isArray(roles) || !roles.every((r) => typeof r === "string")) throw fail(400, "bad_request", "roles must be a list of role names");
  const bad = roles.filter((r) => !SCHOOL_ROLES.includes(r));
  if (bad.length) throw fail(400, "bad_role", `Unknown role ${bad[0]}: roles are ${SCHOOL_ROLES.join(", ")}`);
  const want = SCHOOL_ROLES.filter((r) => roles.includes(r) || ALWAYS_ON.includes(r));
  return want;
}

/**
 * What saving this list would change, without changing anything: which roles
 * go on and off, and for each role going off how many memberships end (by
 * status) and how many open invitations are withdrawn.
 */
export async function schoolRolesPreview(db, schoolId, roles) {
  const s = (await db.query(`select id, group_id, name from school where id = $1 and not is_personal`, [schoolId])).rows[0];
  if (!s) throw fail(404, "not_found", "No such school");
  const want = checkList(roles);
  const now = await schoolRoles(db, schoolId);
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
    school: s, roles: want, before: now, added, removed,
    ends: removed.map((r) => ({ role: r, memberships: by(ending, r), active: by(ending, r, "active"), invitations: by(invites, r) })),
  };
}

/**
 * Saves a school's role list. Roles taken off end their memberships, class
 * places and open invitations at the school. actor = { accountId, personId, capacity, via }.
 */
export async function setSchoolRoles(db, { schoolId, roles, actor = {} }) {
  await db.query(`select id from school where id = $1 for update`, [schoolId]);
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
    await db.query(`delete from school_role where school_id = $1 and role = any($2)`, [schoolId, removed]);
  }
  if (added.length) await db.query(`insert into school_role (school_id, role) select $1, unnest($2::text[]) on conflict do nothing`, [schoolId, added]);
  const result = { school_id: schoolId, roles: p.roles, added, removed, memberships_ended: ended, class_places_ended: classPlaces, invitations_withdrawn: invitations };
  if (added.length || removed.length) {
    await audit(db, { actorAccount: actor.accountId ?? null, actorPerson: actor.personId ?? null, capacity: actor.capacity ?? null, via: actor.via ?? null,
      groupId: p.school.group_id, action: "school.roles.set", targetType: "school", targetId: schoolId,
      before: { roles: p.before }, after: { roles: p.roles, memberships_ended: ended, class_places_ended: classPlaces, invitations_withdrawn: invitations } });
  }
  return result;
}

/** Plain words for a preview: what will happen when the change is saved. */
export function previewLines(p) {
  const lines = [];
  if (p.added.length) lines.push(`Switch on: ${p.added.map((r) => ROLE_LABEL[r]).join(", ")}.`);
  for (const e of p.ends) {
    const parts = [];
    if (e.memberships) parts.push(`${e.memberships} ${e.memberships === 1 ? "person loses" : "people lose"} it (${e.active} active)`);
    if (e.invitations) parts.push(`${e.invitations} open invitation${e.invitations === 1 ? " is" : "s are"} withdrawn`);
    lines.push(`Switch off ${ROLE_LABEL[e.role]}: ${parts.length ? parts.join(", ") : "no one has it"}.`);
  }
  if (p.removed.length) lines.push("Anyone who loses a role is taken out of the classes it gave them. Their login and their other roles stay. Switching the role on again later does not give it back.");
  return lines;
}
