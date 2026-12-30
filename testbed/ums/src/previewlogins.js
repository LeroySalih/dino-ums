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
export async function setPreviewTestSchool(db, { password, ensureAccount = ensureEmailAccount }) {
  const t = TEST_SCHOOL;
  let school = (await db.query(`select * from school where group_id = $1`, [t.group])).rows[0];
  if (!school) {
    await db.query(`insert into "group" (id, kind, name, country_code) values ($1, 'school', 'BISAK (Test)', 'SA')`, [t.group]);
    await db.query(`insert into subscription (group_id, plan_code, status) values ($1, 'school', 'active')`, [t.group]);
    school = (await db.query(
      `insert into school (group_id, name, short_code, country_code, verification, verified_at, is_test)
       values ($1, 'BISAK (Test)', 'bisak-test', 'SA', 'verified', now(), true) returning *`, [t.group])).rows[0];
    await db.query(`insert into school_sign_in_method (school_id, method, enabled) values ($1,'email_password',true), ($1,'pupil_pin',true)`, [school.id]);
    await db.query(`insert into class (id, school_id, group_id, name, code, subject, year_group, academic_year)
                    values ($1, $2, $3, '26-6H', '26-6H', 'Maths', 6, 2026)`, [t.classId, school.id, t.group]);
  }
  for (const p of t.people) {
    const { account } = await ensureAccount(db, { email: p.email, firstName: p.given, lastName: p.family, password: { value: password } });
    // Someone made by hand with this email keeps their own id.
    const person = await ensurePerson(db, { id: p.id, accountId: account.id, groupId: t.group, given: p.given, family: p.family });
    await ensureMembership(db, { personId: person.id, schoolId: school.id, role: p.role, pupilCode: p.pupilCode ?? null });
    if (p.role !== "school_admin") await ensureClassMember(db, { classId: t.classId, personId: person.id, role: p.role });
  }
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
