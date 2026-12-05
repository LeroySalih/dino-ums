// Which classes an app's school licence covers (Leroy, Dec 5 2026;
// docs/design/10-school-agreements.md, "Classes each licence covers").
//
// Some plans cap the classes an app serves across a whole school (features
// max_classes + max_classes_scope = "school": the Materials Shop School Licence
// covers 20). A school admin chooses those classes on UMS's school page
// (/school/:id). Apps read the choice with a context token:
//   GET /v1/me/classes            each class has `licensed`: true/false, or null
//                                 when the school hasn't chosen for that app
//   GET /v1/me/licensed-classes   per school: chosen, limit, class_ids
// Until a school chooses, the app uses its own default.
import { entitlements } from "./billing.js";
import { audit } from "./people.js";
import { requireWritable, schoolApps } from "./agreements.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/** The app's class limit across one school, from the group's plan; null when there is none. */
export async function classLimit(db, groupId, appCode) {
  const f = (await entitlements(db, groupId, appCode)).features ?? {};
  if (f.max_classes_scope !== "school") return null;
  const n = Number(f.max_classes);
  return f.max_classes === null || f.max_classes === undefined || !Number.isFinite(n) ? null : Math.max(0, Math.floor(n));
}

/** The school's active classes, for choosing. */
export async function schoolClasses(db, schoolId) {
  return (await db.query(
    `select c.id, c.name, c.code from class c where c.school_id = $1 and c.status = 'active'
      order by coalesce(c.code, c.name), c.name`, [schoolId])).rows;
}

/** One app's choice at a school: { chosen, changed_at, class_ids }. */
export async function choiceFor(db, schoolId, appCode) {
  const row = (await db.query(`select changed_at from school_app_class_choice where school_id = $1 and app_code = $2`, [schoolId, appCode])).rows[0];
  const ids = row ? (await db.query(
    `select l.class_id from class_app_licence l join class c on c.id = l.class_id
      where c.school_id = $1 and l.app_code = $2 and c.status = 'active'`, [schoolId, appCode])).rows.map((r) => r.class_id) : [];
  return { chosen: Boolean(row), changed_at: row?.changed_at ?? null, class_ids: ids };
}

/** The apps switched on at the school whose plan caps classes across the school, with their choice. */
export async function limitedApps(db, school) {
  const out = [];
  for (const a of await schoolApps(db, school.id)) {
    if (!a.enabled) continue;
    const limit = await classLimit(db, school.group_id, a.app);
    if (limit === null) continue;
    out.push({ app: a.app, name: a.name, limit, ...(await choiceFor(db, school.id, a.app)) });
  }
  return out;
}

/**
 * Sets the classes an app's licence covers at a school. `classIds` = null
 * clears the choice (the app goes back to its own default).
 */
export async function setLicensedClasses(db, { schoolId, appCode, classIds, actor }) {
  const s = (await db.query(`select id, group_id from school where id = $1 and not is_personal`, [schoolId])).rows[0];
  if (!s) throw fail(404, "not_found", "No such school");
  await requireWritable(db, s.group_id);
  const app = (await schoolApps(db, schoolId)).find((a) => a.app === appCode && a.enabled);
  if (!app) throw fail(404, "app_not_enabled", "That app is not switched on at this school");
  const limit = await classLimit(db, s.group_id, appCode);
  if (limit === null) throw fail(409, "no_class_limit", `${app.name} has no class limit at this school, so every class is covered`);
  const before = await choiceFor(db, schoolId, appCode);
  if (classIds === null) {
    await db.query(`delete from class_app_licence l using class c where c.id = l.class_id and c.school_id = $1 and l.app_code = $2`, [schoolId, appCode]);
    await db.query(`delete from school_app_class_choice where school_id = $1 and app_code = $2`, [schoolId, appCode]);
  } else {
    const want = [...new Set(classIds.map(String))];
    if (want.length > limit) throw fail(409, "too_many_classes", `${app.name}'s licence covers ${limit} classes. You picked ${want.length}.`);
    const ok = want.length ? (await db.query(
      `select id from class where school_id = $1 and status = 'active' and id::text = any($2::text[])`, [schoolId, want])).rows.map((r) => r.id) : [];
    if (ok.length !== want.length) throw fail(400, "bad_class", "Some of those classes are not active classes of this school");
    await db.query(`delete from class_app_licence l using class c where c.id = l.class_id and c.school_id = $1 and l.app_code = $2`, [schoolId, appCode]);
    if (ok.length) await db.query(`insert into class_app_licence (class_id, app_code) select unnest($1::uuid[]), $2`, [ok, appCode]);
    await db.query(
      `insert into school_app_class_choice (school_id, app_code, changed_by_account, changed_at) values ($1,$2,$3, now())
       on conflict (school_id, app_code) do update set changed_by_account = excluded.changed_by_account, changed_at = now()`,
      [schoolId, appCode, actor.accountId ?? null]);
  }
  const after = await choiceFor(db, schoolId, appCode);
  await audit(db, { actorAccount: actor.accountId ?? null, actorPerson: actor.personId ?? null, capacity: actor.capacity ?? null, via: actor.via,
    groupId: s.group_id, action: "school_app.licensed_classes", targetType: "school", targetId: schoolId,
    before: { app: appCode, chosen: before.chosen, classes: before.class_ids.length },
    after: { app: appCode, chosen: after.chosen, classes: after.class_ids.length, limit } });
  return { school_id: schoolId, app: appCode, limit, ...after };
}

/** For an app: the person's schools, with each school's limit and chosen classes. */
export async function licensedClassesFor(db, personId, appCode) {
  const schools = (await db.query(
    `select distinct s.id, s.group_id from person p join membership m on m.person_id = p.id and m.status = 'active'
       join school s on s.id = m.school_id and not s.is_personal where p.id = $1`, [personId])).rows;
  const out = [];
  for (const s of schools) {
    const c = await choiceFor(db, s.id, appCode);
    out.push({ school_id: s.id, limit: await classLimit(db, s.group_id, appCode), chosen: c.chosen, class_ids: c.class_ids });
  }
  return out;
}

/** class id -> true/false for the classes of schools that have chosen for the app (others absent). */
export async function licensedMap(db, classIds, appCode) {
  if (!classIds.length || !appCode) return new Map();
  const rows = (await db.query(
    `select c.id, (l.class_id is not null) as licensed from class c
       join school_app_class_choice ch on ch.school_id = c.school_id and ch.app_code = $2
       left join class_app_licence l on l.class_id = c.id and l.app_code = $2
      where c.id = any($1::uuid[])`, [classIds, appCode])).rows;
  return new Map(rows.map((r) => [r.id, r.licensed]));
}
