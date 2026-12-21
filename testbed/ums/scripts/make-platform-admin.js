// Makes a Keycloak user a UMS platform admin, so they can use the admin API
// and the Claude connector (../ums-mcp). Safe in production; run on the server:
//
//   docker compose exec ums node scripts/make-platform-admin.js you@example.sa
//   docker compose exec ums node scripts/make-platform-admin.js you@example.sa --create
//   docker compose exec ums node scripts/make-platform-admin.js you@example.sa --revoke
//
// --create makes the Keycloak user if there is none, with a one-time password
// printed here that must be changed at first sign-in.
//
// GDPR rule 24 (Dec 20 2026): a platform admin gets a SEPARATE admin login (an
// address used for nothing else, in no school) and sets up a one-time code at
// its next sign-in: granting always asks Keycloak for that set-up step. Then
// UMS_ADMIN_TWO_STEP=on and UMS_ADMIN_SEPARATE_LOGIN=on in .env.
import { randomBytes } from "node:crypto";
import { pool } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import * as keycloak from "../src/keycloak.js";
import { audit } from "../src/people.js";

const args = process.argv.slice(2);
const email = args.find((a) => !a.startsWith("--"))?.trim().toLowerCase();
const create = args.includes("--create");
const revoke = args.includes("--revoke");
if (!email || !email.includes("@")) {
  console.error("usage: node scripts/make-platform-admin.js <email> [--create | --revoke]");
  process.exit(2);
}

await migrate({ log: () => {} });
let kcUser = await keycloak.findUserByEmail(email);
let tempPassword = null;
if (!kcUser && create && !revoke) {
  tempPassword = randomBytes(12).toString("base64url");
  const id = await keycloak.createUser({ username: email, email, password: { value: tempPassword, temporary: true }, requiredActions: ["CONFIGURE_TOTP"] });
  kcUser = { id };
}
if (!kcUser) {
  console.error(`No Keycloak user with email ${email}. Create one in the admin console, or add --create.`);
  process.exit(1);
}

const acc = (await pool.query(
  `insert into account (keycloak_sub, email, display_name) values ($1, $2, $3)
   on conflict (keycloak_sub) do update set email = coalesce(account.email, excluded.email)
   returning id, is_platform_admin`, [kcUser.id, email, email])).rows[0];
await pool.query(`update account set is_platform_admin = $2 where id = $1`, [acc.id, !revoke]);
await audit(pool, { via: "cli", action: revoke ? "admin.platform_admin.revoke" : "admin.platform_admin.grant",
  targetType: "account", targetId: acc.id, before: { is_platform_admin: acc.is_platform_admin }, after: { is_platform_admin: !revoke } });

if (!revoke) {
  // Asks for a one-time code set-up at the next sign-in, unless there is one.
  if (!(await keycloak.hasOtp(kcUser.id))) await keycloak.addRequiredAction(kcUser.id, "CONFIGURE_TOTP");
  const member = (await pool.query(
    `select 1 from person p join membership m on m.person_id = p.id where p.account_id = $1 and p.status = 'active' and m.status in ('active','pending') limit 1`, [acc.id])).rowCount;
  if (member) console.warn("Warning: this login is also a member of a school. Use a separate admin login (GDPR rule 24); with UMS_ADMIN_SEPARATE_LOGIN=on it is refused.");
}
console.log(`${email}: platform admin ${revoke ? "removed" : "granted"} (account ${acc.id})`);
if (tempPassword) console.log(`One-time password (change it at first sign-in): ${tempPassword}`);
await pool.end();
