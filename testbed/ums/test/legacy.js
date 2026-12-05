// Test fixture: a solo teacher space as self-service sign-up used to make it
// (before Leroy's Dec 5, 2026 "schools only" decision). Live UMS still has a
// few of these until scripts/cleanup-unverified.js runs.
import { randomUUID } from "node:crypto";

let n = 0;
export async function legacySoloTeacher(db, { accountId = null, given = "Sol", family = "Teacher", sub = randomUUID() } = {}) {
  if (!accountId) {
    accountId = (await db.query(`insert into account (keycloak_sub, email, display_name) values ($1,$2,$3) returning id`,
      [sub, `solo${++n}-${Date.now()}@example.test`, `${given} ${family}`])).rows[0].id;
    await db.query(`insert into app_access (account_id, app_code, status, source) values ($1,'material-shop','active','signup')`, [accountId]);
  }
  const g = (await db.query(`insert into "group" (kind, name, country_code, created_by_account) values ('solo_teacher','Solo teacher','SA',$1) returning id`,
    [accountId])).rows[0].id;
  const school = (await db.query(`insert into school (group_id, name, short_code, is_personal, country_code) values ($1,'Personal school',$2,true,'SA') returning id`,
    [g, `solo-${g.slice(0, 8)}`])).rows[0].id;
  const pe = (await db.query(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,$3,$4) returning id`,
    [accountId, g, given, family])).rows[0].id;
  await db.query(`insert into membership (person_id, school_id, role, status, started_at) values ($1,$2,'teacher','active',now())`, [pe, school]);
  await db.query(`insert into group_role (person_id, role) values ($1,'owner')`, [pe]);
  await db.query(`insert into subscription (group_id, plan_code, status, source) values ($1,'free','active','default')`, [g]);
  return { account_id: accountId, group_id: g, school_id: school, personId: pe, sub };
}
