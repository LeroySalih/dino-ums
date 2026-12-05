// Billing checks from the server, without an app. Run in the ums container:
//   docker compose exec ums node scripts/billing-test.js new-group
//   docker compose exec ums node scripts/billing-test.js trial <group_id> [plan_code]
//   docker compose exec ums node scripts/billing-test.js checkout <group_id> <materials-shop-school|pri_...>
//   docker compose exec ums node scripts/billing-test.js status <group_id>
// checkout only runs with PADDLE_ENV=sandbox (add --production to override).
// Schools only (Leroy, Dec 5, 2026): new-group makes a test school marked
// verified, since only verified schools can have a trial or buy.
import { config } from "../src/config.js";
import { pool, tx } from "../src/db.js";
import { audit } from "../src/people.js";
import { activeSubscriptions, createCheckout, publicSub, startTrial } from "../src/billing.js";

const [cmd, groupId, what] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const UUID = /^[0-9a-f-]{36}$/i;
const die = (m) => { console.error(`billing-test: ${m}`); process.exit(1); };
const needGroup = () => { if (!UUID.test(groupId ?? "")) die("give a group id"); };
const VIA = { capacity: "platform_admin", via: "billing-test" };

async function status() {
  const subs = await activeSubscriptions(pool, groupId);
  console.log("subscriptions (base plan, then one per app):");
  for (const s of subs) console.log(" ", publicSub(s));
  const ev = (await pool.query(
    `select received_at, event_type, outcome, note from paddle_event where group_id = $1 order by received_at desc limit 5`, [groupId])).rows;
  console.log("paddle events:", ev.length ? "" : "none");
  for (const e of ev) console.log(`  ${e.received_at.toISOString()}  ${e.event_type.padEnd(24)} ${e.outcome}  ${e.note ?? ""}`);
}

try {
  if (cmd === "new-group") {
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
    const id = await tx(async (db) => {
      const g = (await db.query(`insert into "group" (kind, name, country_code) values ('school', $1, 'SA') returning id`,
        [`Billing test ${stamp}`])).rows[0].id;
      await db.query(`insert into school (group_id, name, short_code, country_code, verification, verified_at, verification_note)
                      values ($1, $2, $3, 'SA', 'verified', now(), 'billing test school (sandbox)')`,
        [g, `Billing test ${stamp}`, `billing-test-${stamp}`]);
      await db.query(`insert into subscription (group_id, plan_code, status, source)
                      select $1, code, 'active', 'default' from plan where is_default and active limit 1`, [g]);
      await audit(db, { ...VIA, groupId: g, action: "billing_test.new_group", targetType: "group", targetId: g });
      return g;
    });
    console.log(`test group: ${id}  (a standalone verified test school, no people, on the free plan)`);
  } else if (cmd === "trial") {
    needGroup();
    await tx((db) => startTrial(db, { groupId, accountId: null, personId: null, ...VIA, planCode: what ?? null }));
    await status();
  } else if (cmd === "checkout") {
    needGroup();
    if (!what) die("give a plan code (materials-shop-school) or a price id (pri_...)");
    if (config.paddle.env !== "sandbox" && !process.argv.includes("--production")) die(`PADDLE_ENV is ${config.paddle.env}; add --production to really charge`);
    const r = await createCheckout(pool, what.startsWith("pri_") ? { groupId, priceId: what } : { groupId, planCode: what });
    await audit(pool, { ...VIA, groupId, action: "billing.checkout", after: { plan_code: r.plan_code, price_id: r.price_id, transaction_id: r.transaction_id } });
    console.log(`plan ${r.plan_code}, price ${r.price_id}, transaction ${r.transaction_id} (${r.paddle_env})`);
    console.log(`open: ${r.checkout_url ?? "(no URL: set the default payment link in Paddle checkout settings)"}`);
  } else if (cmd === "status") {
    needGroup();
    await status();
  } else {
    die("commands: new-group | trial <group_id> [plan] | checkout <group_id> <plan|price_id> | status <group_id>");
  }
} catch (e) {
  die(e.message);
} finally {
  await pool.end();
}
