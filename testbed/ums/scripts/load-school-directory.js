// Loads the school pick-list for pupils who sign up on their own (GDPR rule 18,
// src/selfsignup.js). Only for an installation with the pick-list switched on
// at Site admin > Installation.
// Run on the server, again whenever the public list changes (it adds and
// updates; a school marked closed in the file leaves the pick-list):
//
//   docker compose exec -T ums node scripts/load-school-directory.js < schools.csv
//   docker compose exec -T ums node scripts/load-school-directory.js --dry-run < schools.csv
//
// The CSV has columns ref, name, town, status (open or closed), or is the UK's
// "Get Information About Schools" download (URN, EstablishmentName, Town,
// EstablishmentStatus (name)). It holds schools only, never people.
import { pool, tx } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { loadInstallation } from "../src/installation.js";
import { loadDirectory, parseDirectoryCsv } from "../src/selfsignup.js";

const dryRun = process.argv.includes("--dry-run");
await migrate({ log: () => {} });
const inst = await loadInstallation(pool);
if (!inst.schoolPickList) {
  console.error(`The school pick-list is off on this installation (${inst.name}). Switch it on at Site admin > Installation first.`);
  process.exit(2);
}
let text = "";
for await (const chunk of process.stdin) text += chunk;
const rows = parseDirectoryCsv(text);
const open = rows.filter((r) => r.status === "open").length;
console.log(`${rows.length} schools in the file (${open} open, ${rows.length - open} closed), country ${inst.dataRegion}.`);
if (dryRun) { console.log("Dry run: nothing saved."); process.exit(0); }
const r = await tx((db) => loadDirectory(db, rows, inst.dataRegion));
console.log(`Added ${r.added}, updated ${r.updated}.`);
await pool.end();
