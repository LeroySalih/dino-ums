// After restoring a backup: deletes again everyone who was deleted since it was
// made (GDPR rule 31; src/deleteagain.js). Reads the list on standard input.
// deploy/scripts/delete-again.sh runs it, before UMS reopens.
//   node scripts/delete-again.js [--yes] < deleted-people.csv
// Ends with 3, having changed nothing, when there are many and --yes is missing.
import { text } from "node:stream/consumers";
import { pool, tx } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import * as keycloak from "../src/keycloak.js";
import { ASK_ABOVE, backAgain, deleteAgain, parseDeleted, waitForKeycloak } from "../src/deleteagain.js";

try {
  const list = parseDeleted(await text(process.stdin));
  await migrate({ log: () => {} }); // the backup may be from an older version
  const people = await backAgain(pool, list);
  const why = Object.entries(Object.groupBy(people, (p) => p.reason)).map(([k, v]) => `${v.length} ${k}`).join(", ");
  console.log(people.length ? `${people.length} people were deleted after this backup was made and are back (${why}).` : "Nobody who was deleted is back.");
  if (people.length > ASK_ABOVE && !process.argv.includes("--yes")) process.exitCode = 3;
  else {
    if (people.length) await waitForKeycloak(() => keycloak.findUserByUsername("delete-again"));
    const r = await deleteAgain({ tx, deleteLogin: (sub) => keycloak.deleteUser(sub) }, people);
    if (people.length) console.log(`Deleted again: ${r.deleted}.`);
    for (const l of r.left) console.log(`NOT deleted, do it at Site admin > People: ${l.person_id}: ${l.why}`);
  }
} catch (e) {
  console.error(`delete-again: ${e.message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
