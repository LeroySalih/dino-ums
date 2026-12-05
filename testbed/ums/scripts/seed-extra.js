// Adds UMS-only test data that DINO cannot express (DINO is one school):
//  - "Al Noor Schools", a group with two schools, where Noor Haddad (imported
//    from DINO) also teaches. She then has two groups and gets the picker.
//  - A school admin there, and a class of PIN pupils.
// Run after the DINO import. Re-runnable. New logins use password UMS_TEST_PASSWORD.
import { writeFile, mkdir } from "node:fs/promises";
import { pool, tx } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { createPinPupil, ensureEmailAccount, ensurePerson, ensureMembership, ensureClassMember } from "../src/people.js";

if (process.env.NODE_ENV === "production") {
  console.error("seed:extra makes test logins with a known password; it will not run when NODE_ENV=production.");
  process.exit(1);
}
const PASSWORD = process.env.UMS_TEST_PASSWORD ?? "Ums-test-1";
await migrate({ log: () => {} });

async function ensureGroup(db, { kind, name, country = "SA" }) {
  const g = (await db.query(`select * from "group" where name = $1 and kind = $2`, [name, kind])).rows[0];
  if (g) return g;
  const created = (await db.query(`insert into "group" (kind, name, country_code) values ($1,$2,$3) returning *`, [kind, name, country])).rows[0];
  await db.query(`insert into subscription (group_id, plan_code, status) values ($1, $2, 'active')`, [created.id, kind === "organisation" ? "school" : "free"]);
  return created;
}
async function ensureSchool(db, group, { name, code, personal = false, city = null }) {
  const s = (await db.query(`select * from school where short_code = $1`, [code])).rows[0];
  if (s) return s;
  const created = (await db.query(
    `insert into school (group_id, name, short_code, is_personal, country_code, city, verification) values ($1,$2,$3,$4,'SA',$5,$6) returning *`,
    [group.id, name, code, personal, city, personal ? "unverified" : "verified"])).rows[0];
  await db.query(`insert into school_sign_in_method (school_id, method, enabled) values ($1,'email_password',true), ($1,'pupil_pin',$2)`, [created.id, !personal]);
  return created;
}
async function ensureClass(db, school, { code, name, subject, year }) {
  return (await db.query(
    `insert into class (school_id, group_id, name, code, subject, year_group, academic_year) values ($1,$2,$3,$4,$5,$6,2025)
     on conflict (school_id, code) do update set name = excluded.name returning *`,
    [school.id, school.group_id, name, code, subject, year])).rows[0];
}
async function staff(db, group, school, { email, first, last, role, groupRole }) {
  const { account } = await ensureEmailAccount(db, { email, firstName: first, lastName: last, password: { value: PASSWORD } });
  const person = await ensurePerson(db, { accountId: account.id, groupId: group.id, given: first, family: last });
  await ensureMembership(db, { personId: person.id, schoolId: school.id, role });
  if (groupRole) await db.query(`insert into group_role (person_id, role) values ($1,$2) on conflict do nothing`, [person.id, groupRole]);
  return person;
}

const cards = [];
await tx(async (db) => {
  const org = await ensureGroup(db, { kind: "organisation", name: "Al Noor Schools" });
  const riyadh = await ensureSchool(db, org, { name: "Al Noor Riyadh", code: "alnoor-riyadh", city: "Riyadh" });
  const jeddah = await ensureSchool(db, org, { name: "Al Noor Jeddah", code: "alnoor-jeddah", city: "Jeddah" });

  const admin = await staff(db, org, riyadh, { email: "huda.admin@alnoor.test", first: "Huda", last: "Saeed", role: "school_admin", groupRole: "admin" });
  await ensureMembership(db, { personId: admin.id, schoolId: jeddah.id, role: "school_admin" });

  // Noor already has an account from the DINO import (noor.haddad@westfield.test).
  const noorAcc = (await db.query(`select * from account where email = 'noor.haddad@westfield.test'`)).rows[0];
  if (!noorAcc) throw new Error("Run the DINO import first (Noor Haddad's account is missing)");
  const noor = await ensurePerson(db, { accountId: noorAcc.id, groupId: org.id, given: "Noor", family: "Haddad" });
  await ensureMembership(db, { personId: noor.id, schoolId: riyadh.id, role: "teacher" });

  const c7 = await ensureClass(db, riyadh, { code: "25-7R-DT", name: "Year 7 Design (Riyadh)", subject: "Design & Technology", year: 7 });
  await ensureClassMember(db, { classId: c7.id, personId: noor.id, role: "teacher" });
  const c9 = await ensureClass(db, jeddah, { code: "25-9J-SC", name: "Year 9 Science (Jeddah)", subject: "Science", year: 9 });
  const omarJ = await staff(db, org, jeddah, { email: "omar.jeddah@alnoor.test", first: "Omar", last: "Fayed", role: "teacher" });
  await ensureClassMember(db, { classId: c9.id, personId: omarJ.id, role: "teacher" });

  const existing = (await db.query(`select count(*)::int as n from class_member where class_id = $1 and role = 'pupil'`, [c7.id])).rows[0].n;
  if (!existing) {
    for (const [given, family, code] of [["Rayan", "Otaibi", "ro01"], ["Joud", "Harbi", "jh02"], ["Malak", "Zahrani", "mz03"]]) {
      cards.push(await createPinPupil(db, { school: riyadh, classId: c7.id, given, family, pupilCode: code, addedBy: noor.id }));
    }
  }
});

// Testbed schools: switch on DINO and the Materials Shop, and record an interim
// data agreement (signed by a school admin or teacher) where there is none, so
// pupils can sign in (docs/design/10-school-agreements.md).
await pool.query(`insert into school_app (school_id, app_code)
                  select s.id, a.code from school s cross join app a
                   where not s.is_personal and s.verification = 'verified' and a.approved and a.code in ('dino','material-shop')
                  on conflict do nothing`);
await pool.query(`insert into school_agreement (group_id, version, is_interim, method, signer_person_id, signer_account_id, signer_name, signer_role, note)
                  select distinct on (s.group_id) s.group_id, 'testbed', true, 'recorded', p.id, p.account_id,
                         coalesce(nullif(trim(concat_ws(' ', p.given_name, p.family_name)), ''), 'Testbed'), 'Testbed', 'seed-extra'
                    from school s join membership m on m.school_id = s.id and m.status = 'active' and m.role in ('school_admin','teacher')
                    join person p on p.id = m.person_id
                   where not s.is_personal and s.verification = 'verified'
                     and not exists (select 1 from school_agreement sa where sa.group_id = s.group_id and sa.ended_at is null)
                   order by s.group_id, (m.role = 'school_admin') desc`);

// Sign-up (docs/design/08-sign-up.md): UMS may send people back to DINO-lite.
await pool.query(`update app set return_urls = '{http://localhost:3000/}' where code = 'dino' and return_urls = '{}'`);

console.log("Extra UMS test data is in place.");
console.log(`  Logins made here use password ${PASSWORD}: huda.admin@alnoor.test, omar.jeddah@alnoor.test`);
console.log("  noor.haddad@westfield.test now has two groups (Westfield and Al Noor), so she sees the group picker.");
if (cards.length) {
  await mkdir("out", { recursive: true });
  const file = "out/alnoor-pin-cards.csv";
  await writeFile(file, ["name,school_code,pupil_id,pin", ...cards.map((c) => `${c.username},${c.school_code},${c.pupil_id},${c.pin}`)].join("\n") + "\n", { mode: 0o600 });
  console.log(`  PIN pupils in Al Noor Riyadh 25-7R-DT: ${cards.map((c) => `${c.school_code} / ${c.pupil_id} / ${c.pin}`).join(", ")} (also in ${file})`);
}
await pool.end();
