// Year leaders (Leroy, Dec 22 2026; migration 040): staff with the
// year_leader role and the years they lead. The school's rules decide what they
// see for the pupils in those years (reach year_group, src/access.js).
import { schoolShownSql } from "./appschools.js";
import { audit } from "./people.js";
import { requireSchoolRole } from "./schoolroles.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
export const YEARS = Array.from({ length: 14 }, (_, i) => i);
export const yearLabel = (y) => (Number(y) === 0 ? "Reception" : `Year ${y}`);

/** The school's year leaders: [{ person_id, name, years }]. Someone just given the role leads no years yet. */
export async function yearLeaders(db, schoolId) {
  return (await db.query(
    `select p.id as person_id, short_name(p.given_name, p.family_name) as name,
            coalesce((select array_agg(y.year_group::int order by y.year_group) from staff_year y where y.school_id = m.school_id and y.person_id = p.id), '{}') as years
       from membership m join person p on p.id = m.person_id
      where m.school_id = $1 and m.role = 'year_leader' and m.status = 'active' order by 2, 1`, [schoolId])).rows;
}

/** Active staff who could be made a year leader. */
export async function yearLeaderChoices(db, schoolId) {
  return (await db.query(
    `select p.id as person_id, short_name(p.given_name, p.family_name) as name, string_agg(school_role_label(m.school_id, m.role), ', ' order by m.role) as roles
       from membership m join person p on p.id = m.person_id
      where m.school_id = $1 and m.status = 'active' and m.role <> 'pupil' and p.status = 'active'
      group by p.id having not bool_or(m.role = 'year_leader') order by 2, 1`, [schoolId])).rows;
}

/**
 * Sets the years a member of staff leads. The first year gives them the
 * year_leader role; an empty list takes it away. Their other roles stay.
 */
export async function setYearLeader(db, { schoolId, personId, years, actor = {} }) {
  const s = (await db.query(`select id, group_id from school where id = $1 and not is_personal for update`, [schoolId])).rows[0];
  if (!s) throw fail(404, "not_found", "No such school");
  const list = [...new Set((Array.isArray(years) ? years : []).map(Number))].sort((a, b) => a - b);
  if (!list.every((y) => YEARS.includes(y))) throw fail(400, "bad_request", `years must be ${YEARS[0]} (Reception) to ${YEARS.at(-1)}`);
  const roles = (await db.query(`select id, role from membership where school_id = $1 and person_id = $2 and status = 'active' and role <> 'pupil'`, [schoolId, personId])).rows;
  if (!roles.length) throw fail(404, "not_found", "No such member of staff at this school");
  const has = roles.find((r) => r.role === "year_leader");
  const before = (await db.query(`select coalesce(array_agg(year_group::int order by year_group), '{}') as y from staff_year where school_id = $1 and person_id = $2`, [schoolId, personId])).rows[0].y;
  if (!list.length) {
    if (has && roles.length === 1) throw fail(409, "only_role", "Year leader is this person's only role here. Give them another role first, or end their place at the school");
    if (has) await db.query(`update membership set status = 'left', ended_at = now() where id = $1`, [has.id]);
  } else {
    await requireSchoolRole(db, schoolId, "year_leader");
    if (!has) await db.query(`insert into membership (person_id, school_id, role, status, started_at, decided_at) values ($1,$2,'year_leader','active',now(),now())`, [personId, schoolId]);
    await db.query(`delete from staff_year where school_id = $1 and person_id = $2`, [schoolId, personId]);
    await db.query(`insert into staff_year (school_id, person_id, year_group, added_by) select $1, $2, y, $4 from unnest($3::int[]) y`, [schoolId, personId, list, actor.personId ?? null]);
  }
  await audit(db, { actorAccount: actor.accountId ?? null, actorPerson: actor.personId ?? null, capacity: actor.capacity ?? null, via: actor.via ?? null,
    groupId: s.group_id, action: "school.year_leader", targetType: "person", targetId: personId, before: { years: before }, after: { school: schoolId, years: list } });
  return { school_id: schoolId, person_id: personId, years: list };
}

/** The active classes in the years a person leads, at schools whose rules are on. */
export async function yearClasses(db, personId, app = null) {
  return (await db.query(
    `select c.id, c.code, c.name, c.subject, c.year_group, c.academic_year, c.school_id, s.name as school_name
       from staff_year y join school s on s.id = y.school_id and s.status = 'active' and s.access_rules = 'on'
       join class c on c.school_id = y.school_id and c.year_group = y.year_group and c.status = 'active'
      where y.person_id = $1 and ($2::text is null or ${schoolShownSql("s", "$2")}) and exists (select 1 from membership m where m.school_id = y.school_id and m.person_id = $1 and m.role = 'year_leader' and m.status = 'active')
      order by s.name, c.year_group, c.code, c.name`, [personId, app])).rows;
}

/** The capacity that lets a year leader open a class roster (only where the rules are on), or null. */
export async function yearCapacity(db, personId, cls) {
  return (await yearClasses(db, personId)).some((c) => c.id === cls.id) ? `year_leader:year:${cls.year_group}` : null;
}
