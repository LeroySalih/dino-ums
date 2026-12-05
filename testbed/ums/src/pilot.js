// Pilot schools (Leroy, Dec 5 2026). Pilot is a SCHOOL setting: while a
// school's pilot runs (school.rollout = 'pilot', until school.pilot_until),
// the school works normally (all classes, all pupils) even before it is
// verified and before a data agreement is recorded. Then the school is
// verified, signs its agreement and simply carries on. After the pilot's last
// day, the usual rules apply: verified, with a data agreement in force.
import { audit } from "./people.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/** SQL: school `a` is running a pilot today (Riyadh date). */
export const pilotRunning = (a = "s") =>
  `(${a}.rollout = 'pilot' and (${a}.pilot_until is null or ${a}.pilot_until >= (now() at time zone 'Asia/Riyadh')::date))`;
/** SQL: school `a` can have staff, classes and pupils: verified, or in a running pilot. */
export const schoolOpen = (a = "s") => `(${a}.verification = 'verified' or ${pilotRunning(a)})`;

const riyadhToday = () => new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
const ymd = (d) => (d instanceof Date ? new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10) : String(d).slice(0, 10));
/** The same as schoolOpen, for a school row. */
export const isPilotRunning = (s) => s?.rollout === "pilot" && (!s.pilot_until || ymd(s.pilot_until) >= riyadhToday());
export const isSchoolOpen = (s) => s?.verification === "verified" || isPilotRunning(s);

/** pilot_until: 'YYYY-MM-DD', the last day of the pilot (Riyadh time); null = no end date. */
export async function setSchoolRollout(db, { schoolId, rollout, pilotUntil = null, actor }) {
  if (!["pilot", "school_wide"].includes(rollout)) throw fail(400, "bad_request", "rollout must be pilot or school_wide");
  if (pilotUntil != null && !/^\d{4}-\d{2}-\d{2}$/.test(String(pilotUntil))) throw fail(400, "bad_request", "pilot_until must be a date, e.g. 2027-06-30");
  if (rollout !== "pilot") pilotUntil = null;
  const s = (await db.query(`select id, group_id, rollout, pilot_until from school where id = $1 and not is_personal for update`, [schoolId])).rows[0];
  if (!s) throw fail(404, "not_found", "No such school");
  await db.query(`update school set rollout = $2, pilot_until = $3 where id = $1`, [schoolId, rollout, pilotUntil]);
  await audit(db, { actorAccount: actor.accountId ?? null, actorPerson: actor.personId ?? null, capacity: actor.capacity ?? null, via: actor.via,
    groupId: s.group_id, action: "school.rollout", targetType: "school", targetId: schoolId,
    before: { rollout: s.rollout, pilot_until: s.pilot_until }, after: { rollout, pilot_until: pilotUntil } });
  return { school_id: schoolId, rollout, pilot_until: pilotUntil };
}
