// Plants the canaries (src/canary.js, GDPR design rule 17). Safe to run again:
// what is already planted is left alone. Run on the server:
//
//   docker compose exec ums node scripts/plant-canaries.js [--email ops-xxxx@your-domain]
//   docker compose exec ums node scripts/plant-canaries.js --decoy "label"
//
// --email   the bait login's address. Best: an address on a domain you own
//           that nobody uses, so any mail to it is a sign too. Default: made up.
// --decoy   makes one more bait key and prints it ONCE, to put in a decoy
//           file somewhere a thief would look (e.g. /opt/dino-ums/deploy/.env.old).
//           The label says where you put it.
import { pool, tx } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { addKey, list, plant } from "../src/canary.js";

const args = process.argv.slice(2);
const val = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
const email = val("--email");
const decoy = val("--decoy");
if ((args.includes("--email") && !email?.includes("@")) || (args.includes("--decoy") && !decoy)) {
  console.error('usage: node scripts/plant-canaries.js [--email address] [--decoy "where it is"]');
  process.exit(2);
}

await migrate({ log: () => {} });
const made = await tx((db) => plant(db, { email }));
console.log(made.length ? `Planted: ${made.join(", ")}.` : "The canaries were already planted.");
if (decoy) {
  const key = await tx((db) => addKey(db, `decoy: ${decoy}`));
  console.log(`\nDecoy key (shown once; put it in the decoy file, e.g. as UMS_API_KEY=...):\n${key}\n`);
}
for (const c of await list(pool)) {
  console.log(`  ${c.kind.padEnd(5)} ${c.label}  ${c.seen_count ? `USED ${c.seen_count}x, last ${c.last_seen_at.toISOString()}` : "never used"}`);
}
await pool.end();
