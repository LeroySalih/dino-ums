// The UMS preview's own logins (Leroy, 17-12-2026), on top of the testbed's made-up data:
//  - test@mr-salih.org: site (platform) admin, in no school;
//  - leroysalih@bisak-test.org: school admin of a made-up school "BISAK" (short code bisak).
// Both use password UMS_TEST_PASSWORD (default Ums-test-1). Run by scripts/preview.sh after the DINO
// import and before seed:extra (which switches apps on and records an interim data agreement for
// every verified school, BISAK included). Re-runnable. Refused when NODE_ENV=production.
import { pool, tx } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { ensureEmailAccount, ensurePerson, ensureMembership } from "../src/people.js";

if (process.env.NODE_ENV === "production") {
  console.error("preview-logins makes logins with a known password; it will not run when NODE_ENV=production.");
  process.exit(1);
}
const PASSWORD = process.env.UMS_TEST_PASSWORD ?? "Ums-test-1";
export const SITE_ADMIN = "test@mr-salih.org";
export const SCHOOL_ADMIN = "leroysalih@bisak-test.org";
await migrate({ log: () => {} });

await tx(async (db) => {
  const site = (await ensureEmailAccount(db, { email: SITE_ADMIN, firstName: "Test", lastName: "Admin", password: { value: PASSWORD } })).account;
  await db.query(`update account set is_platform_admin = true where id = $1`, [site.id]);

  let school = (await db.query(`select * from school where short_code = 'bisak'`)).rows[0];
  if (!school) {
    const group = (await db.query(`insert into "group" (kind, name, country_code) values ('school', 'BISAK', 'SA') returning *`)).rows[0];
    await db.query(`insert into subscription (group_id, plan_code, status) values ($1, 'school', 'active')`, [group.id]);
    school = (await db.query(
      `insert into school (group_id, name, short_code, email_domain, country_code, verification, verified_at)
       values ($1, 'BISAK', 'bisak', 'bisak-test.org', 'SA', 'verified', now()) returning *`, [group.id])).rows[0];
    await db.query(`insert into school_sign_in_method (school_id, method, enabled) values ($1,'email_password',true), ($1,'pupil_pin',true)`, [school.id]);
  }
  const acc = (await ensureEmailAccount(db, { email: SCHOOL_ADMIN, firstName: "Leroy", lastName: "Salih", password: { value: PASSWORD } })).account;
  const person = await ensurePerson(db, { accountId: acc.id, groupId: school.group_id, given: "Leroy", family: "Salih" });
  await ensureMembership(db, { personId: person.id, schoolId: school.id, role: "school_admin" });
  await db.query(`insert into group_role (person_id, role) values ($1, 'admin') on conflict do nothing`, [person.id]);
});

console.log(`Preview logins (password ${PASSWORD}): ${SITE_ADMIN} (site admin), ${SCHOOL_ADMIN} (school admin of BISAK)`);
await pool.end();
