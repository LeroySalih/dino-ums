// Sends a test message on every alert channel that is set up (ntfy, email,
// webhook; src/alerts.js) and says which worked. Exits 1 if one failed or none
// is set up. Changes nothing in the database.
//
//   docker compose exec ums node scripts/test-alert.js
import { sendTest } from "../src/alerts.js";

const results = await sendTest();
for (const r of results) console.log(`${r.ok ? "OK     " : "FAILED "} ${r.channel}${r.error ? `: ${r.error}` : ""}`);
if (!results.length) console.log("No alert channel is set up (UMS_NTFY_*, UMS_ALERT_EMAIL, UMS_ALERT_WEBHOOK in deploy/.env).");
process.exitCode = results.length && results.every((r) => r.ok) ? 0 : 1;
