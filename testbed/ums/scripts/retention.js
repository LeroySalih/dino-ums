// Schools whose data agreement ended more than UMS_READ_ONLY_MONTHS (12) ago:
// their data is deleted (src/retention.js). The server does this by itself
// every few hours; this script shows what is due, or runs it now.
//
//   docker compose exec ums node scripts/retention.js            preview, changes nothing
//   docker compose exec ums node scripts/retention.js --confirm  delete what is due now
import { pool, tx } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import * as keycloak from "../src/keycloak.js";
import { planRetention, runRetention } from "../src/retention.js";

const confirm = process.argv.includes("--confirm");
try {
  await migrate({ log: () => {} });
  if (!confirm) {
    const due = await tx((db) => planRetention(db));
    if (!due.length) console.log("Nothing is due for deletion.");
    for (const g of due) {
      console.log(`${g.group_id}  ended ${new Date(g.ended_at).toISOString().slice(0, 10)}  read-only until ${g.read_only_until.slice(0, 10)}  `
        + `people ${g.people}  classes ${g.classes}  activity ${g.activity_events}  logins deleted ${g.logins_deleted.length}, kept ${g.logins_kept}`);
    }
    if (due.length) console.log("\nPreview only. Run with --confirm to delete these now (the server would do it at its next sweep).");
  } else {
    const done = await runRetention({ tx, deleteLogin: (sub) => keycloak.deleteUser(sub), log: console.log });
    console.log(`Done. Deleted ${done.length} group(s).`);
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
