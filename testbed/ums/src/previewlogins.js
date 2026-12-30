// The UMS preview's own logins (Leroy, 17-12-2026 and 19-12-2026), on top of the testbed's made-up data:
//  - leroy@mr-salih-test.org: the preview's only site (platform) admin, in no school;
//  - leroy@bisak-test.org: school admin of a made-up school "BISAK" (short code bisak).
// Used by scripts/preview-logins.js, which scripts/preview.sh runs on every start. Re-runnable: it
// also takes site admin away from every other preview login (e.g. the earlier test@mr-salih.org
// and the made-up DINO Leroy), and ends the earlier BISAK school admin leroysalih@bisak-test.org's
// place there, so an existing preview database needs no reset.
import { config } from "./config.js";
import { ensureEmailAccount, ensurePerson, ensureMembership, ensureClassMember } from "./people.js";

export const SITE_ADMIN = "leroy@mr-salih-test.org";
export const SCHOOL_ADMIN = "leroy@bisak-test.org";
const OLD_SCHOOL_ADMINS = ["leroysalih@bisak-test.org"];

// The made-up school that Maths Ranger's preview keeps its starting tests and answers for, by these
// ids (maths-ranger server/previewSeed.mjs, and the only group its preview lets in). Same ids here, so
// that preview works with this UMS and still does after a reset. Teacher t01, pupil p01 and school admin
// a01, who opens its school pages (Privacy and parents, Parents).
export const TEST_SCHOOL = {
  group: "d036ae02-aa03-48df-98d4-6c56d9a5e2b8", classId: "3da7ae1c-0ad0-4817-867a-0e3877cdcdab",
  people: [
    { id: "b4795c55-d5fd-4ac6-9b5c-f70045abaaef", role: "teacher", email: "t01@bisak-test.org", given: "Tess", family: "Hawthorne" },
    { id: "c9b7c80e-a5db-4ecb-89a8-15b847278dfc", role: "pupil", email: "p01@bisak-test.org", given: "Piper", family: "Larkspur", pupilCode: "p01" },
    { id: "d9046c6e-0e22-42b7-be44-6e12e9d3d7b9", role: "school_admin", email: "a01@bisak-test.org", given: "Ada", family: "Rowan" },
  ],
};

/**
 * More made-up places, to try an app at a trust and the group chooser (Dec 30 2026). Fixed ids, so an app's
 * preview can name them and a reset keeps them:
 *  - a second school in BISAK (Test)'s group, where t01 teaches and p01 is a pupil too. Its own
 *    school admin a02 can switch an app off at just that school;
 *  - a second group, Oakfield (Test). Teacher t02 teaches there and in a class of their own at BISAK (Test).
 */
export const MORE_SCHOOLS = {
  north: { id: "5d255cf9-a907-4411-a670-cc03ecaa6709", group: TEST_SCHOOL.group, name: "BISAK (Test) North", code: "bisak-test-north", classId: "8e15aef8-f42a-45f6-b0ba-063553df4cf7", className: "26-6N", year: 6 },
  oakfield: { id: "2c8c03fa-1567-4995-a292-9edff66a37cb", group: "e41eb95e-3f39-4a7e-8cde-919a147f79ab", name: "Oakfield (Test)", code: "oakfield-test", classId: "15a381ab-eb19-43ab-8e17-8d9896f51053", className: "26-5A", year: 5 },
};
const T02_CLASS = { id: "caa6863e-724c-4b4c-8a52-ea6949306fe8", name: "26-5T", year: 5 };   // at BISAK (Test)
export const T02 = { email: "t02@bisak-test.org", given: "Theo", family: "Marsh", ids: { [TEST_SCHOOL.group]: "1619e6ab-7223-4f1e-9ee1-ac31f37b5d76", [MORE_SCHOOLS.oakfield.group]: "a2fddb5c-73ff-4e7c-afb2-5b005b1cd97b" } };
export const A02 = { email: "a02@bisak-test.org", given: "Alma", family: "Finch", id: "c8aedbf3-b3ae-4c6a-b529-800e5e468a6f" };

const addClass = (db, { id, schoolId, group, name, year }) => db.query(
  `insert into class (id, school_id, group_id, name, code, subject, year_group, academic_year) values ($1, $2, $3, $4, $4, 'Maths', $5, 2026) on conflict do nothing`,
  [id, schoolId, group, name, year]);
/** A made-up school and, when the group is new too, its group. Nothing changes for one that is there. */
async function addSchool(db, { id = null, group, name, code }) {
  const have = (await db.query(`select * from school where short_code = $1`, [code])).rows[0];
  if (have) return have;
  if ((await db.query(`insert into "group" (id, kind, name, country_code) values ($1, 'school', $2, 'SA') on conflict (id) do nothing`, [group, name])).rowCount) {
    await db.query(`insert into subscription (group_id, plan_code, status) values ($1, 'school', 'active')`, [group]);
  }
  const school = (await db.query(
    `insert into school (id, group_id, name, short_code, country_code, verification, verified_at, is_test)
     values (coalesce($1, gen_random_uuid()), $2, $3, $4, 'SA', 'verified', now(), true) returning *`, [id, group, name, code])).rows[0];
  await db.query(`insert into school_sign_in_method (school_id, method, enabled) values ($1,'email_password',true), ($1,'pupil_pin',true)`, [school.id]);
  return school;
}

export async function setPreviewTestSchool(db, { password, ensureAccount = ensureEmailAccount }) {
  const t = TEST_SCHOOL, { north, oakfield } = MORE_SCHOOLS;
  /** One place for one login, which is made if it isn't there. Someone made by hand with this email keeps their own id. */
  const place = async (p, { id, group, schoolId, role, classId = null }) => {
    const { account } = await ensureAccount(db, { email: p.email, firstName: p.given, lastName: p.family, password: { value: password } });
    const person = await ensurePerson(db, { id, accountId: account.id, groupId: group, given: p.given, family: p.family });
    await ensureMembership(db, { personId: person.id, schoolId, role, pupilCode: p.pupilCode ?? null });
    if (classId) await ensureClassMember(db, { classId, personId: person.id, role });
  };
  const school = await addSchool(db, { group: t.group, name: "BISAK (Test)", code: "bisak-test" });
  await addClass(db, { id: t.classId, schoolId: school.id, group: t.group, name: "26-6H", year: 6 });
  for (const p of t.people) await place(p, { id: p.id, group: t.group, schoolId: school.id, role: p.role, classId: p.role === "school_admin" ? null : t.classId });

  for (const s of [north, oakfield]) {
    await addSchool(db, s);
    await addClass(db, { id: s.classId, schoolId: s.id, group: s.group, name: s.className, year: s.year });
  }
  await addClass(db, { ...T02_CLASS, schoolId: school.id, group: t.group });
  for (const p of t.people.filter((x) => x.role !== "school_admin")) await place(p, { id: p.id, group: t.group, schoolId: north.id, role: p.role, classId: north.classId });
  await place(A02, { id: A02.id, group: t.group, schoolId: north.id, role: "school_admin" });
  await place(T02, { id: T02.ids[t.group], group: t.group, schoolId: school.id, role: "teacher", classId: T02_CLASS.id });
  await place(T02, { id: T02.ids[oakfield.group], group: oakfield.group, schoolId: oakfield.id, role: "teacher", classId: oakfield.classId });
  return { schoolId: school.id };
}

export async function setPreviewLogins(db, { password, publicUrl = config.publicUrl, ensureAccount = ensureEmailAccount }) {
  const site = (await ensureAccount(db, { email: SITE_ADMIN, firstName: "Leroy", lastName: "Salih", password: { value: password } })).account;
  await db.query(`update account set is_platform_admin = (id = $1) where is_platform_admin or id = $1`, [site.id]);

  let school = (await db.query(`select * from school where short_code = 'bisak'`)).rows[0];
  if (!school) {
    const group = (await db.query(`insert into "group" (kind, name, country_code) values ('school', 'BISAK', 'SA') returning *`)).rows[0];
    await db.query(`insert into subscription (group_id, plan_code, status) values ($1, 'school', 'active')`, [group.id]);
    school = (await db.query(
      `insert into school (group_id, name, short_code, email_domain, country_code, verification, verified_at)
       values ($1, 'BISAK', 'bisak', 'bisak-test.org', 'SA', 'verified', now()) returning *`, [group.id])).rows[0];
    await db.query(`insert into school_sign_in_method (school_id, method, enabled) values ($1,'email_password',true), ($1,'pupil_pin',true)`, [school.id]);
  }
  const acc = (await ensureAccount(db, { email: SCHOOL_ADMIN, firstName: "Leroy", lastName: "Salih", password: { value: password } })).account;
  const person = await ensurePerson(db, { accountId: acc.id, groupId: school.group_id, given: "Leroy", family: "Salih" });
  await ensureMembership(db, { personId: person.id, schoolId: school.id, role: "school_admin" });
  await db.query(`insert into group_role (person_id, role) values ($1, 'admin') on conflict do nothing`, [person.id]);
  await db.query(
    `update membership m set status = 'left', ended_at = now()
       from person p join account a on a.id = p.account_id
      where p.id = m.person_id and m.school_id = $1 and m.status = 'active' and a.email = any($2)`, [school.id, OLD_SCHOOL_ADMINS]);
  // DINO-lite (app code dino, at /dino on the preview) asks for the sensitive group and the school's
  // additional fields as well, to try them out (Leroy, 19-12-2026 and 22-12-2026). Asking only: each school admin
  // approves it on their school page (Pupil data). Re-running puts the request back as it was.
  await db.query(`delete from app_scope where app_code = 'dino'`);
  await db.query(`insert into app_scope (app_code, group_key, actions) values
    ('dino', 'basic', '{create,read}'), ('dino', 'sign_in', '{read,update}'), ('dino', 'sensitive', '{create,read,update,delete}'),
    ('dino', 'additional', '{create,read,update,delete}')`);
  // DINO-lite takes every sign-in flow, to try the sign-up wizard (/signup?app=dino); the
  // return address lets the wizard's last screen go back to it. It takes classes
  // without a school too (/account/classes?app=dino).
  await db.query(`update app set approved = true, self_signup = true, no_school_classes = true, guest = true, parent_home_accounts = true, teacher_flow = true, school_flow = true, return_urls = $1 where code = 'dino'`, [[`${publicUrl}/dino/`]]);
  return { siteAdminId: site.id, schoolId: school.id };
}
