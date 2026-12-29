// Someone asked for a class, pupil, school or group at a school that isn't
// theirs, and was refused (GDPR rule 15: cross-school reads; CROSS_SCHOOL_DENIED
// in the breach detection document). UMS writes it to the audit log, and
// src/alerts.js flags it high, so an alert goes out at once. Ids only.
//
// Being refused at your own school (a teacher opening an admin page) is not this.
import { audit } from "./people.js";

const PATH = /^\/v1\/(classes|persons|schools|groups)\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})(?:\/|$)/i;
const KIND = { classes: "class", persons: "person", schools: "school", groups: "group" };
const WHERE = {
  class: `select group_id, array[school_id] as schools from class where id = $1`,
  school: `select group_id, array[id] as schools from school where id = $1`,
  group: `select id as group_id, '{}'::uuid[] as schools from "group" where id = $1`,
  person: `select p.group_id, array(select distinct m.school_id from membership m where m.person_id = p.id) as schools from person p where p.id = $1`,
};

/** What a refused API path was about: { type, id }, or null. */
export function targetOf(path) {
  const m = PATH.exec(String(path ?? ""));
  return m ? { type: KIND[m[1].toLowerCase()], id: m[2] } : null;
}

/**
 * Writes the refusal to the audit log if the target exists and is at a school
 * the account has nothing to do with. Returns true when it wrote one.
 */
export async function noteCrossSchool(db, { accountId, personId = null, via = null, target, code = null }) {
  if (!accountId || !target) return false;
  const t = (await db.query(WHERE[target.type], [target.id])).rows[0];
  if (!t) return false;
  const theirs = (await db.query(
    `select exists (select 1 from membership m join person p on p.id = m.person_id
                     where p.account_id = $1 and m.school_id = any($2) and m.status = 'active')
         or exists (select 1 from guardianship g join person p on p.id = g.guardian_person_id
                      join membership m on m.person_id = g.pupil_person_id
                     where p.account_id = $1 and g.status = 'active' and m.school_id = any($2))
         or exists (select 1 from group_role r join person p on p.id = r.person_id where p.account_id = $1 and p.group_id = $3)
         or (cardinality($2::uuid[]) = 0 and exists (select 1 from person p where p.account_id = $1 and p.group_id = $3)) as yes`,
    [accountId, t.schools, t.group_id])).rows[0].yes;
  if (theirs) return false;
  await audit(db, { actorAccount: accountId, actorPerson: personId, via, groupId: t.group_id, action: "access.cross_school",
    targetType: target.type, targetId: target.id, after: { code, school_ids: t.schools }, outcome: "refused" });
  return true;
}
