// Apps start with every sign-in flow off (migration 059). For tests about something
// else: these apps, or every app there is, take their schools' people.
export const schoolFlowsOn = (db, codes = null) => db.query(`update app set teacher_flow = true, school_flow = true where $1::text[] is null or code = any($1)`, [codes]);
