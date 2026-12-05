// Pilot schools (Leroy, Dec 5 2026): pupils only in pilot classes.
//
// school.rollout = 'pilot' | 'school_wide'; class.pilot marks the classes in
// the pilot. In a pilot school a pupil can join, be let in, be given a pupil
// card, or sign in to an app only through a pilot class. A parent signs in
// only for a child who can. Staff are not limited.
import { audit } from "./people.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/** Throws unless the class can take pupils (school-wide school, or a pilot class). */
export async function requirePilotClass(db, classId) {
  const c = (await db.query(`select c.pilot, s.rollout from class c join school s on s.id = c.school_id where c.id = $1`, [classId])).rows[0];
  if (c && c.rollout === "pilot" && !c.pilot) throw fail(403, "class_not_in_pilot", "This school is running a pilot, and this class is not part of it yet");
}

/**
 * Can this person (a pupil, or a parent) sign in? True if any pupil place they
 * have (or a child has) is at a school-wide school or in a pilot class.
 * People with no pupil place and no children are not limited here.
 */
export async function pupilMaySignIn(db, personId) {
  const r = (await db.query(
    `with who as (
       select $1::uuid as pid
       union select g.pupil_person_id from guardianship g where g.guardian_person_id = $1 and g.status = 'active'),
     places as (
       select m.person_id, s.rollout,
              exists (select 1 from class_member cm join class c on c.id = cm.class_id
                       where cm.person_id = m.person_id and cm.role = 'pupil' and cm.status = 'active'
                         and c.school_id = s.id and c.status = 'active' and c.pilot) as in_pilot_class
         from membership m join school s on s.id = m.school_id
        where m.person_id in (select pid from who) and m.role = 'pupil' and m.status = 'active')
     select count(*)::int as places, count(*) filter (where rollout = 'school_wide' or in_pilot_class)::int as allowed from places`, [personId])).rows[0];
  return r.places === 0 || r.allowed > 0;
}

export async function setSchoolRollout(db, { schoolId, rollout, actor }) {
  if (!["pilot", "school_wide"].includes(rollout)) throw fail(400, "bad_request", "rollout must be pilot or school_wide");
  const s = (await db.query(`select id, group_id, rollout from school where id = $1 and not is_personal for update`, [schoolId])).rows[0];
  if (!s) throw fail(404, "not_found", "No such school");
  await db.query(`update school set rollout = $2 where id = $1`, [schoolId, rollout]);
  await audit(db, { actorAccount: actor.accountId ?? null, actorPerson: actor.personId ?? null, capacity: actor.capacity ?? null, via: actor.via,
    groupId: s.group_id, action: "school.rollout", targetType: "school", targetId: schoolId, before: { rollout: s.rollout }, after: { rollout } });
  return { school_id: schoolId, rollout };
}

export async function setClassPilot(db, { classId, pilot, actor }) {
  const c = (await db.query(`select id, group_id, school_id, pilot from class where id = $1 for update`, [classId])).rows[0];
  if (!c) throw fail(404, "not_found", "No such class");
  await db.query(`update class set pilot = $2 where id = $1`, [classId, !!pilot]);
  await audit(db, { actorAccount: actor.accountId ?? null, actorPerson: actor.personId ?? null, capacity: actor.capacity ?? null, via: actor.via,
    groupId: c.group_id, action: pilot ? "class.pilot_on" : "class.pilot_off", targetType: "class", targetId: classId });
  return { class_id: classId, school_id: c.school_id, pilot: !!pilot };
}
