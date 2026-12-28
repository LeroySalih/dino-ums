// The UMS preview's own logins (Leroy, 17-12-2026 and 19-12-2026), on top of the testbed's made-up data:
//  - leroy@mr-salih-test.org: the preview's only site (platform) admin, in no school;
//  - leroy@bisak-test.org: school admin of a made-up school "BISAK" (short code bisak).
// Used by scripts/preview-logins.js, which scripts/preview.sh runs on every start. Re-runnable: it
// also takes site admin away from every other preview login (e.g. the earlier test@mr-salih.org
// and the made-up DINO Leroy), and ends the earlier BISAK school admin leroysalih@bisak-test.org's
// place there, so an existing preview database needs no reset.
import { config } from "./config.js";
import { ensureEmailAccount, ensurePerson, ensureMembership } from "./people.js";

export const SITE_ADMIN = "leroy@mr-salih-test.org";
export const SCHOOL_ADMIN = "leroy@bisak-test.org";
const OLD_SCHOOL_ADMINS = ["leroysalih@bisak-test.org"];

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
  // DINO-lite takes home accounts, to try the sign-up wizard (/signup?app=dino); the
  // return address lets the wizard's last screen go back to it. It takes classes
  // without a school too (/account/classes?app=dino).
  await db.query(`update app set approved = true, self_signup = true, no_school_classes = true, return_urls = $1 where code = 'dino'`, [[`${publicUrl}/dino/`]]);
  return { siteAdminId: site.id, schoolId: school.id };
}
