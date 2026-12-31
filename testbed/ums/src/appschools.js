// What an app gets about a school that has it switched off: nothing about the school's people
// (Leroy's 1.1 release, Dec 30 2026). In a trust, someone let in through one school may also be at
// another one where the app is off; and a context token lives on for up to 15 minutes after a
// switch-off. So the lists leave such a school out, and a request about it answers 403 app_not_enabled.
// The changes feed (src/changes.js) is not narrowed: an app must still hear what to delete.

const fail = (status, code, message, details) => Object.assign(new Error(message), { status, code, details });

/**
 * SQL: is the app on at the school? The rule for signing in to it (appEnabledFor, src/agreements.js):
 * approved, and switched on by the school. `school` and `app` are SQL expressions.
 */
export const appOnSql = (school, app) => `exists (select 1 from school_app aos join app aoa on aoa.code = aos.app_code and aoa.approved
  where aos.school_id = ${school} and aos.app_code = ${app} and aos.enabled)`;

/** SQL for school row `s`: as appOnSql, and a class without a school, which has no such switch, always counts. */
export const schoolShownSql = (s, app) => `(${s}.is_personal or ${appOnSql(`${s}.id`, app)})`;

/** Is the school shown to the app that asks? UMS's own pages (`ums`) see every school. */
export async function schoolShown(db, schoolId, appCode) {
  if (appCode === "ums") return true;
  return (await db.query(`select ${schoolShownSql("s", "$2")} as yes from school s where s.id = $1`, [schoolId, appCode ?? null])).rows[0]?.yes ?? false;
}

export const appOff = (appCode) => fail(403, "app_not_enabled", `This school has not switched this app (${appCode}) on`, { app: appCode });

/**
 * Refuses a request about a school that has the app off. Someone who isn't at that school gets the
 * request's usual refusal instead (this returns), which tells them nothing and is flagged (src/crossschool.js).
 * capacity: what the caller's token lets them do there, if anything.
 */
export async function requireAppOn(db, { ctx, schoolId, capacity = null }) {
  if (await schoolShown(db, schoolId, ctx.aud)) return;
  if (capacity || await staffAt(db, ctx.sub, schoolId)) throw appOff(ctx.aud);
}

export const staffAt = async (db, personId, schoolId) =>
  (await db.query(`select 1 from membership where person_id = $1 and school_id = $2 and status = 'active' and role <> 'pupil' limit 1`, [personId, schoolId])).rowCount > 0;
