// What a school admin does to the school's own staff and classes (Leroy, Dec
// 16 and 30 2026; docs/design/23-staff-and-classes.md). The pages are in
// src/schoolpeoplepages.js.
//
//   staff    archive, restore, change the name and the classes taught
//   classes  make, change, archive, restore
//
// Only school admins do any of this: teachers can't invite staff or make
// classes. New staff come in by invitation only (src/invitations.js), and so
// does someone on the staff who needs another role.
//
// Archiving someone ends every staff role they have at the school, takes them
// out of the classes they teach there and withdraws their open invitations.
// Their login stays (they may be at another school). GDPR rule 13: they are
// deleted 90 days after that by the leavers job (src/retentionjobs.js), and the
// apps hear of both through the change feed. Restoring within the 90 days gives
// back the roles, not the classes (Leroy, Dec 17 2026).
//
// Every function takes the school's id and finds people and classes only inside
// that school, so an id from another school is "not found".
import { config } from "./config.js";
import { audit, renamePerson } from "./people.js";
import { requireWritable } from "./agreements.js";
import { isSchoolOpen } from "./pilot.js";
import { newJoinCode } from "./classes.js";
import { maskEmail } from "./invitations.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const LIVE = ["pending", "invited", "active", "suspended"];
const NOT_STAFF = ["pupil", "guardian"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const restoreDays = () => config.retention.leaverDays;
/** "26-6H · Year 6 Maths", or just one of the two. */
export const classLabel = (c) => (c.code ? `${c.code}${c.name && c.name !== c.code ? ` · ${c.name}` : ""}` : c.name ?? "");

const audited = (db, school, actor, action, targetType, targetId, before, after) => audit(db, {
  actorAccount: actor.accountId ?? null, actorPerson: actor.personId ?? null, capacity: actor.capacity ?? null, via: actor.via ?? null,
  groupId: school.group_id, action, targetType, targetId, before, after });

/** The school, locked, so two admins can't archive each other at the same moment. */
async function lockSchool(db, schoolId) {
  const s = (await db.query(`select * from school where id = $1 and status = 'active' and not is_personal for update`, [schoolId])).rows[0];
  if (!s) throw fail(404, "not_found", "No such school");
  return s;
}

const idList = (v, what) => {
  const ids = [...new Set([v ?? []].flat().map((x) => String(x).toLowerCase()))];
  if (!ids.every((x) => UUID.test(x))) throw fail(400, "bad_request", `Choose ${what} from the list`);
  return ids;
};

/** The active classes with these ids at the school; refuses the lot if one isn't there. */
export async function activeClasses(db, schoolId, classIds) {
  const ids = idList(classIds, "classes");
  if (!ids.length) return [];
  const rows = (await db.query(
    `select id, code, name from class where school_id = $1 and status = 'active' and id = any($2::uuid[]) order by coalesce(code, name), name`, [schoolId, ids])).rows;
  if (rows.length !== ids.length) throw fail(400, "bad_class", "Some of those classes are not active classes of this school");
  return rows;
}

// --- staff ----------------------------------------------------------------------

const STAFF_CLASSES = `coalesce((select json_agg(json_build_object('id', c.id, 'code', c.code, 'name', c.name) order by coalesce(c.code, c.name))
    from class_member cm join class c on c.id = cm.class_id
   where cm.person_id = p.id and cm.role = 'teacher' and cm.status = 'active' and c.school_id = $1 and c.status = 'active'), '[]')`;

/** Everyone on the staff now: [{ person_id, name, email, roles: [{ role, label }], classes }]. */
export async function staffList(db, schoolId, personId = null) {
  return (await db.query(
    `select p.id as person_id, short_name(p.given_name, p.family_name) as name, p.given_name, p.family_name, a.email::text as email, a.username::text as username,
            json_agg(json_build_object('role', m.role, 'label', school_role_label(m.school_id, m.role), 'status', m.status) order by m.role) as roles,
            ${STAFF_CLASSES} as classes
       from membership m join person p on p.id = m.person_id join account a on a.id = p.account_id
      where m.school_id = $1 and m.status in ('active','suspended') and not (m.role = any($2)) and ($3::uuid is null or p.id = $3)
      group by p.id, a.id order by 2, 1`, [schoolId, NOT_STAFF, personId])).rows;
}

/**
 * Staff who left in the last 90 days and have no staff role here now: the roles
 * they had when they left, and the day they are deleted (null when they are
 * still at another school of the group, so they are not deleted).
 */
export async function archivedStaff(db, schoolId, personId = null) {
  return (await db.query(
    `with last as (select person_id, max(ended_at) as left_at from membership
                    where school_id = $1 and not (role = any($2)) group by person_id
                   having bool_and(status <> all($3)) and bool_or(status = 'left'))
     select p.id as person_id, short_name(p.given_name, p.family_name) as name, a.email::text as email, a.username::text as username, l.left_at,
            json_agg(json_build_object('role', m.role, 'label', school_role_label(m.school_id, m.role)) order by m.role) as roles,
            case when not exists (select 1 from membership o where o.person_id = p.id and o.status = any($3)) then l.left_at + make_interval(days => $4) end as delete_on
       from last l join person p on p.id = l.person_id join account a on a.id = p.account_id
       join membership m on m.person_id = p.id and m.school_id = $1 and m.status = 'left' and m.ended_at = l.left_at and not (m.role = any($2))
      where l.left_at > now() - make_interval(days => $4) and ($5::uuid is null or p.id = $5)
      group by p.id, a.id, l.left_at order by l.left_at desc, 2`, [schoolId, NOT_STAFF, LIVE, restoreDays(), personId])).rows;
}

async function oneStaff(db, schoolId, personId) {
  const p = UUID.test(String(personId)) ? (await staffList(db, schoolId, personId))[0] : null;
  if (!p) throw fail(404, "not_found", "No such member of staff at this school");
  return p;
}

/** Why this person can't be archived, or null. */
export async function archiveBlocker(db, { schoolId, personId, actor }) {
  if (personId === actor.personId) return "You can't archive yourself. Ask another school admin to do it.";
  // Someone who looks after the whole group (a trust) keeps their access through that, so ending the school roles would not be enough.
  if ((await db.query(`select 1 from group_role where person_id = $1`, [personId])).rowCount) return "This person looks after the whole school group. Ask mr-salih.org to take that away first.";
  const admins = (await db.query(
    `select bool_or(person_id = $2) as is_admin, count(*) filter (where person_id <> $2)::int as others
       from membership where school_id = $1 and role = 'school_admin' and status = 'active'`, [schoolId, personId])).rows[0];
  if (admins.is_admin && !admins.others) return "This is the school's only school admin. Invite another one first.";
  return null;
}

/** Ends all of a person's staff roles and class places at the school. */
export async function archiveStaff(db, { schoolId, personId, actor }) {
  const s = await lockSchool(db, schoolId);
  const p = await oneStaff(db, schoolId, personId);
  const why = await archiveBlocker(db, { schoolId, personId: p.person_id, actor });
  if (why) throw fail(409, "cannot_archive", why);
  const roles = (await db.query(
    `update membership set status = 'left', ended_at = now(), suspended_with_school = false
      where school_id = $1 and person_id = $2 and not (role = any($3)) and status = any($4) returning role`, [schoolId, p.person_id, NOT_STAFF, LIVE])).rows.map((r) => r.role);
  const places = (await db.query(
    `update class_member cm set status = 'left', left_at = now() from class c
      where c.id = cm.class_id and c.school_id = $1 and cm.person_id = $2 and cm.role = 'teacher' and cm.status <> 'left'`, [schoolId, p.person_id])).rowCount;
  await db.query(`delete from staff_year where school_id = $1 and person_id = $2`, [schoolId, p.person_id]);
  const invitations = p.email ? (await db.query(
    `update invitation set revoked_at = now()
      where school_id = $1 and email = $2 and not (role = any($3)) and accepted_at is null and revoked_at is null`, [schoolId, p.email, NOT_STAFF])).rowCount : 0;
  await audited(db, s, actor, "staff.archive", "person", p.person_id, { roles }, { school: schoolId, class_places_ended: places, invitations_withdrawn: invitations });
  return { person_id: p.person_id, roles, class_places_ended: places, invitations_withdrawn: invitations };
}

/** Gives back the roles someone had when they were archived. No classes: the school admin adds those again. */
export async function restoreStaff(db, { schoolId, personId, actor }) {
  const s = await lockSchool(db, schoolId);
  await requireWritable(db, s.group_id);
  const p = UUID.test(String(personId)) ? (await archivedStaff(db, schoolId, personId))[0] : null;
  if (!p) throw fail(404, "not_found", "Nobody with that id was archived in the last 90 days");
  // A role the school has stopped using since can't come back.
  const roles = (await db.query(
    `update membership m set status = 'active', ended_at = null
      where m.id in (select distinct on (x.role) x.id from membership x join school_role r on r.school_id = x.school_id and r.role = x.role and r.archived_at is null
                      where x.school_id = $1 and x.person_id = $2 and x.status = 'left' and not (x.role = any($3))
                        and x.ended_at = (select max(ended_at) from membership where school_id = $1 and person_id = $2 and not (role = any($3))) order by x.role, x.started_at desc nulls last)
      returning m.role`, [schoolId, p.person_id, NOT_STAFF])).rows.map((r) => r.role);
  if (!roles.length) throw fail(409, "role_not_used", "The school no longer uses the roles this person had. Restore a role first, or invite them again");
  await audited(db, s, actor, "staff.restore", "person", p.person_id, null, { school: schoolId, roles });
  return { person_id: p.person_id, roles };
}

const nameOf = (v) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 80);

/** Changes a member of staff's name and, for a teacher, the classes they teach at this school. */
export async function updateStaff(db, { schoolId, personId, given, family, classIds = null, actor, kc }) {
  const s = await lockSchool(db, schoolId);
  await requireWritable(db, s.group_id);
  const p = await oneStaff(db, schoolId, personId);
  const first = nameOf(given), last = nameOf(family);
  if (!first || !last) throw fail(400, "bad_request", "Type a first name and a family name");
  const renamed = first !== (p.given_name ?? "") || last !== (p.family_name ?? "");
  let change = { added: [], removed: [] };
  if (classIds) {
    const want = (await activeClasses(db, schoolId, classIds)).map((c) => c.id);
    const have = p.classes.map((c) => c.id);
    change = { added: want.filter((x) => !have.includes(x)), removed: have.filter((x) => !want.includes(x)) };
    if (change.added.length && !p.roles.some((r) => r.role === "teacher" && r.status === "active")) throw fail(409, "not_a_teacher", "Only a teacher can be given classes. Send them an invitation as a teacher first");
    for (const id of change.added) await place(db, id, p.person_id, actor);
    for (const id of change.removed) await unplace(db, id, p.person_id);
  }
  if (renamed || change.added.length || change.removed.length) {
    await audited(db, s, actor, "staff.update", "person", p.person_id, null,
      { school: schoolId, name_changed: renamed, classes_added: change.added, classes_removed: change.removed });
  }
  // Last, because it also changes the login's name in Keycloak, which can't be rolled back.
  if (renamed) await renamePerson(db, { personId: p.person_id, given: first, family: last, ...(kc ? { kc } : {}) });
  return { person_id: p.person_id, renamed, ...change };
}

const place = (db, classId, personId, actor) => db.query(
  `insert into class_member (class_id, person_id, role, status, added_by) values ($1,$2,'teacher','active',$3)
   on conflict (class_id, person_id, role) do update set status = 'active', left_at = null, joined_at = now(), added_by = excluded.added_by`, [classId, personId, actor.personId ?? null]);
const unplace = (db, classId, personId) => db.query(
  `update class_member set status = 'left', left_at = now() where class_id = $1 and person_id = $2 and role = 'teacher' and status <> 'left'`, [classId, personId]);

// --- classes ----------------------------------------------------------------------

/** The school's classes, archived ones last: details, join code and numbers. */
export async function classList(db, schoolId, classId = null) {
  return (await db.query(
    `select c.id, c.code, c.name, c.subject, c.year_group, c.academic_year, c.join_code, c.join_policy, c.status, c.archived_at,
            coalesce((select json_agg(json_build_object('person_id', p.id, 'name', short_name(p.given_name, p.family_name)) order by p.given_name, p.family_name)
                        from class_member cm join person p on p.id = cm.person_id where cm.class_id = c.id and cm.role = 'teacher' and cm.status = 'active'), '[]') as teachers,
            (select count(*) from class_member cm where cm.class_id = c.id and cm.role = 'pupil' and cm.status = 'active')::int as pupils,
            (select count(*) from class_member cm where cm.class_id = c.id and cm.role = 'pupil' and cm.status = 'pending')::int as waiting
       from class c where c.school_id = $1 and ($2::uuid is null or c.id = $2)
      order by c.status, coalesce(c.code, c.name), c.name`, [schoolId, classId])).rows;
}

async function oneClass(db, schoolId, classId) {
  const c = UUID.test(String(classId)) ? (await classList(db, schoolId, classId))[0] : null;
  if (!c) throw fail(404, "not_found", "No such class at this school");
  return c;
}

/** The people who can be chosen as a class's teachers: active teachers at the school. */
export async function teacherChoices(db, schoolId) {
  return (await staffList(db, schoolId)).filter((p) => p.roles.some((r) => r.role === "teacher" && r.status === "active"));
}

const wholeNumber = (v, min, max, message) => {
  const t = String(v ?? "").trim();
  if (!t) return null;
  if (!/^\d{1,4}$/.test(t) || Number(t) < min || Number(t) > max) throw fail(400, "bad_request", message);
  return Number(t);
};
const short = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max) || null;

function classValues(v) {
  const name = short(v.name, 120);
  if (!name) throw fail(400, "bad_request", "Give the class a name");
  return { name, code: short(v.code, 40), subject: short(v.subject, 80),
    year: wholeNumber(v.year_group, 0, 14, "The year group must be a number from 0 (Reception) to 14"),
    academic: wholeNumber(v.academic_year, 2000, 2100, "The school year must be the year it starts in, such as 2026"),
    // Every pupil who joins waits for a yes, so the school chooses only open or closed.
    policy: v.join_policy === "closed" ? "closed" : "approval" };
}

/** Runs a write that may break a class's unique code or join code. */
async function writeClass(db, run) {
  for (let i = 0; ; i++) {
    await db.query("savepoint write_class");
    try {
      return await run();
    } catch (e) {
      await db.query("rollback to savepoint write_class");
      if (e.code !== "23505") throw e;
      if (/join_code/.test(e.constraint ?? "") && i < 5) continue;
      throw fail(409, "class_code_taken", "A class with that code already exists in this school. It may be an archived one");
    }
  }
}

/** Makes `teacherIds` the class's teachers. Someone already teaching it may stay; a new one must be a teacher here. */
async function setTeachers(db, { schoolId, classId, teacherIds, actor }) {
  const want = idList(teacherIds, "teachers");
  const have = (await db.query(`select person_id from class_member where class_id = $1 and role = 'teacher' and status = 'active'`, [classId])).rows.map((r) => r.person_id);
  const added = want.filter((x) => !have.includes(x)), removed = have.filter((x) => !want.includes(x));
  const can = new Set((await teacherChoices(db, schoolId)).map((p) => p.person_id));
  if (!added.every((x) => can.has(x))) throw fail(400, "not_a_teacher", "Every teacher must be an active teacher at this school");
  for (const id of added) await place(db, classId, id, actor);
  for (const id of removed) await unplace(db, classId, id);
  return { added, removed };
}

/** Makes a class, with its teachers (none is allowed: they can be invited later). */
export async function makeClass(db, { schoolId, values, teacherIds = [], actor }) {
  const v = classValues(values);
  const s = await lockSchool(db, schoolId);
  if (!isSchoolOpen(s)) throw fail(403, "school_not_verified", "Classes can only be made in a verified school");
  await requireWritable(db, s.group_id);
  const c = await writeClass(db, async () => (await db.query(
    `insert into class (school_id, group_id, name, code, subject, year_group, academic_year, join_code, join_policy, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id, name, code`,
    [s.id, s.group_id, v.name, v.code, v.subject, v.year, v.academic, newJoinCode(), v.policy, actor.personId ?? null])).rows[0]);
  const t = await setTeachers(db, { schoolId, classId: c.id, teacherIds, actor });
  await audited(db, s, actor, "class.create", "class", c.id, null, { name: c.name, school: s.id, teachers: t.added });
  return c;
}

/** Changes a class's details and teachers. A blank box clears what was there. */
export async function changeClass(db, { schoolId, classId, values, teacherIds = null, actor }) {
  const v = classValues(values);
  const s = await lockSchool(db, schoolId);
  await requireWritable(db, s.group_id);
  const before = await oneClass(db, schoolId, classId);
  if (before.status !== "active") throw fail(409, "class_archived", "This class is archived. Restore it before changing it");
  await writeClass(db, () => db.query(
    `update class set name = $2, code = $3, subject = $4, year_group = $5, academic_year = $6, join_policy = $7 where id = $1`,
    [before.id, v.name, v.code, v.subject, v.year, v.academic, v.policy]));
  const t = teacherIds ? await setTeachers(db, { schoolId, classId: before.id, teacherIds, actor }) : { added: [], removed: [] };
  const old = { name: before.name, code: before.code, subject: before.subject, year_group: before.year_group, academic_year: before.academic_year, join_policy: before.join_policy };
  const now = { name: v.name, code: v.code, subject: v.subject, year_group: v.year, academic_year: v.academic, join_policy: v.policy };
  await audited(db, s, actor, "class.update", "class", before.id, old, { ...now, teachers_added: t.added, teachers_removed: t.removed });
  return { id: before.id, ...t };
}

/** Archives a class (apps stop listing it, nobody can join it; people and work are kept) or restores it. */
export async function setClassArchived(db, { schoolId, classId, archived, actor }) {
  const s = await lockSchool(db, schoolId);
  await requireWritable(db, s.group_id);
  const c = await oneClass(db, schoolId, classId);
  const status = archived ? "archived" : "active";
  if (c.status === status) return { id: c.id, status };
  await db.query(`update class set status = $2, archived_with_school = false where id = $1`, [c.id, status]);
  await audited(db, s, actor, archived ? "class.archive" : "class.restore", "class", c.id, { status: c.status }, { status });
  return { id: c.id, status };
}

// --- invitations waiting for an answer ----------------------------------------------

/** Staff invitations not yet accepted, withdrawn ones left out: with their classes that are still active. */
export async function waitingInvitations(db, schoolId, invitationId = null) {
  return (await db.query(
    `select i.id, i.email::text as email, i.role, school_role_label(i.school_id, i.role) as label, i.sent_at, i.expires_at, i.expires_at < now() as expired,
            coalesce((select json_agg(json_build_object('id', c.id, 'code', c.code, 'name', c.name) order by coalesce(c.code, c.name))
                        from invitation_class ic join class c on c.id = ic.class_id and c.status = 'active' where ic.invitation_id = i.id), '[]') as classes
       from invitation i where i.school_id = $1 and i.accepted_at is null and i.revoked_at is null and not (i.role = any($2)) and i.role <> 'group_admin'
        and i.expires_at > now() - interval '90 days' and ($3::uuid is null or i.id = $3)
      order by i.expires_at desc`, [schoolId, NOT_STAFF, invitationId])).rows;
}

export async function oneInvitation(db, schoolId, id) {
  const i = UUID.test(String(id)) ? (await waitingInvitations(db, schoolId, id))[0] : null;
  if (!i) throw fail(404, "not_found", "That invitation has been used or withdrawn");
  return i;
}

export async function withdrawInvitation(db, { schoolId, id, actor }) {
  const s = await lockSchool(db, schoolId);
  const i = await oneInvitation(db, schoolId, id);
  await db.query(`update invitation set revoked_at = now() where id = $1`, [i.id]);
  await audited(db, s, actor, "invitation.revoke", "invitation", i.id, null, { email: maskEmail(i.email) });
  return i;
}
