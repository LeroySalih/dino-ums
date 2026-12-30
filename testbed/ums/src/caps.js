// A person's capacities in their group, as they go into the context token.
// One entry per capacity, never merged (docs/design/02-auth-and-tokens.md).
import { schoolShownSql } from "./appschools.js";
import { config } from "./config.js";
import { asViewer } from "./db.js";

/** app: the app they are for. Schools that have it switched off, and children only at such schools, are left out. */
export async function capsFor(db, personId, { app = null } = {}) {
  const caps = [];

  // A pupil who signed up alone (src/selfsignup.js): one capacity, nothing
  // else. Their home group has no school, class, membership or guardian.
  // A child's home account set up by a parent (Dec 21 2026) is the same. The
  // parent is a person in that home group too, with the group's owner and
  // billing roles and a guardian link: they get those capacities below.
  const kind = (await db.query(`select g.kind from person p join "group" g on g.id = p.group_id where p.id = $1`, [personId])).rows[0]?.kind;
  if (kind === "home" && !(await db.query(`select 1 from group_role where person_id = $1`, [personId])).rowCount) return [{ r: "home_pupil" }];

  // A class without a school (src/noschool.js): the usual capacities with no
  // school, and always a list of classes.
  if (kind === "no_school") {
    const rows = (await db.query(
      `select m.role, coalesce(array_agg(c.id order by c.code) filter (where c.id is not null), '{}') as classes
         from membership m left join class_member cm on cm.person_id = m.person_id and cm.role = m.role and cm.status = 'active'
         left join class c on c.id = cm.class_id and c.status = 'active'
        where m.person_id = $1 and m.status = 'active' and m.role in ('teacher','pupil') group by m.role`, [personId])).rows;
    return rows.map((r) => ({ r: r.role, school: null, classes: r.classes }));
  }

  const memberships = (await db.query(
    `select m.role, m.school_id, school_role_label(m.school_id, m.role) as label
       from membership m join school s on s.id = m.school_id
      where m.person_id = $1 and m.status = 'active'
        -- A school that has switched parent access off (GDPR rule 11) gives its parents nothing.
        and (m.role <> 'guardian' or s.parent_access)
        and ($2::text is null or ${schoolShownSql("s", "$2")})
      order by m.role`,
    [personId, app])).rows;

  for (const m of memberships) {
    if (m.role === "teacher" || m.role === "pupil") {
      const classes = (await db.query(
        `select cm.class_id from class_member cm join class c on c.id = cm.class_id
          where cm.person_id = $1 and cm.role = $2 and cm.status = 'active' and c.school_id = $3 and c.status = 'active'
          order by c.code`, [personId, m.role, m.school_id])).rows.map((r) => r.class_id);
      caps.push({ r: m.role, school: m.school_id, classes: classes.length > config.capClassLimit ? "*" : classes });
    } else if (m.role === "year_leader") {
      // The years they lead (src/yearleaders.js).
      const years = (await db.query(`select year_group::int as y from staff_year where person_id = $1 and school_id = $2 order by 1`, [personId, m.school_id])).rows.map((r) => r.y);
      caps.push({ r: m.role, school: m.school_id, years });
    } else if (m.role.startsWith("custom_")) {
      // A role the school added (src/schoolroles.js): staff, no classes, with the school's name for it.
      caps.push({ r: m.role, school: m.school_id, name: m.label });
    } else {
      caps.push({ r: m.role, school: m.school_id });
    }
  }

  // Apps show a parent the children in their token, so the database checks this list too: it is
  // read as the person themselves (row level security, migrations 040 and 063), on a connection
  // of its own. Call capsFor outside a transaction that has just changed their links.
  const pupils = (await asViewer(personId, (own) => own.query(
    `select g.pupil_person_id from guardianship g join person p on p.id = g.pupil_person_id
      where g.guardian_person_id = $1 and g.status = 'active' and p.status = 'active' and child_visible(p.id)
        and ($2::text is null or ${childShownSql("p", "$2")})`, [personId, app]))).rows.map((r) => r.pupil_person_id);
  if (pupils.length) caps.push({ r: "guardian", pupils });

  const groupRoles = (await db.query(`select role from group_role where person_id = $1`, [personId])).rows;
  for (const g of groupRoles) caps.push({ r: `group_${g.role}` });

  return caps;
}

/** SQL: is the child (person row `p`) at a school that has the app on? A home child is at none, and always counts. */
export const childShownSql = (p, app) => `(not exists (select 1 from membership cm join school cs on cs.id = cm.school_id
    where cm.person_id = ${p}.id and cm.role = 'pupil' and cm.status = 'active' and cs.status = 'active' and not cs.is_personal)
  or exists (select 1 from membership cm join school cs on cs.id = cm.school_id
    where cm.person_id = ${p}.id and cm.role = 'pupil' and cm.status = 'active' and cs.status = 'active' and ${schoolShownSql("cs", app)}))`;

/** The first capacity that lets this caller act for a class, or null. */
export function capacityForClass(caps, cls, { teacherOnly = false } = {}) {
  for (const c of caps) {
    if (c.r === "teacher" && (c.classes === "*" ? c.school === cls.school_id : c.classes.includes(cls.id))) return `teacher:class:${cls.id}`;
  }
  if (!teacherOnly) {
    for (const c of caps) if (c.r === "school_admin" && c.school === cls.school_id) return `school_admin:school:${cls.school_id}`;
  }
  return null;
}
