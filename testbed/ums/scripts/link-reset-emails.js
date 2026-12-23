// Makes "Forgot your password?" work for accounts whose email address UMS
// holds but Keycloak doesn't (src/pupilemail.js, linkResetEmails). Safe to run
// again. Prints account ids only, never an address.
//
//   docker compose exec ums node scripts/link-reset-emails.js             what it would do
//   docker compose exec ums node scripts/link-reset-emails.js --confirm   do it
import { pool } from "../src/db.js";
import { linkResetEmails } from "../src/pupilemail.js";

const apply = process.argv.includes("--confirm");
const r = await linkResetEmails(pool, { apply });
console.log(`${r.checked} accounts with an email address checked.`);
console.log(`${apply ? "Linked" : "To link"}: ${r.linked.length}${r.linked.length ? `\n  ${r.linked.join("\n  ")}` : ""}`);
if (r.clash.length) console.log(`Address already on another login, left alone: ${r.clash.length}\n  ${r.clash.join("\n  ")}`);
if (r.no_login.length) console.log(`No Keycloak login: ${r.no_login.length}\n  ${r.no_login.join("\n  ")}`);
if (!apply && r.linked.length) console.log("Nothing changed. Run again with --confirm to do it.");
await pool.end();
