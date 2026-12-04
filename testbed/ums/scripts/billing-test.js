// Billing checks from the server, without an app. Run in the ums container:
//   docker compose exec ums node scripts/billing-test.js new-group
//   docker compose exec ums node scripts/billing-test.js trial <group_id> [plan_code]
//   docker compose exec ums node scripts/billing-test.js checkout <group_id> <materials-shop-teacher-paid|materials-shop-school|pri_...>
//   docker compose exec ums node scripts/billing-test.js status <group_id>
//   docker compose exec ums node scripts/billing-test.js new-teacher <school_group_id>
//   docker compose exec ums node scripts/billing-test.js sync
// checkout only runs with PADDLE_ENV=sandbox (add --production to override).
import { config } from "../src/config.js";
import { pool, tx } from "../src/db.js";
import { audit } from "../src/people.js";
import { activeSubscriptions, createCheckout, publicSub, startTrial } from "../src/billing.js";
import { ensureSoloGroup, syncLicencePauses } from "../src/licences.js";
import { randomUUID } from "node:crypto";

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
  const lp = (await pool.query(
    `select state, paddle_subscription_id, covering_group_id, last_error, updated_at from licence_pause
      where teacher_group_id = $1 or covering_group_id = $1 order by requested_at desc limit 5`, [groupId])).rows;
  if (lp.length) console.log("licence pauses:");
  for (const p of lp) console.log(`  ${p.updated_at.toISOString()}  ${p.state.padEnd(16)} ${p.paddle_subscription_id}${p.last_error ? `  error: ${p.last_error}` : ""}`);
}

try {
  if (cmd === "new-group") {
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
    const id = await tx(async (db) => {
      const g = (await db.query(`insert into "group" (kind, name, country_code) values ('school', $1, 'SA') returning id`,
        [`Billing test ${stamp}`])).rows[0].id;
      await db.query(`insert into school (group_id, name, short_code, country_code) values ($1, $2, $3, 'SA')`,
        [g, `Billing test ${stamp}`, `billing-test-${stamp}`]);
      await db.query(`insert into subscription (group_id, plan_code, status, source)
                      select $1, code, 'active', 'default' from plan where is_default and active limit 1`, [g]);
      await audit(db, { ...VIA, groupId: g, action: "billing_test.new_group", targetType: "group", targetId: g });
      return g;
    });
    console.log(`test group: ${id}  (a standalone school, no people, on the free plan)`);
  } else if (cmd === "trial") {
    needGroup();
    await tx((db) => startTrial(db, { groupId, accountId: null, personId: null, ...VIA, planCode: what ?? null }));
    await status();
  } else if (cmd === "checkout") {
    needGroup();
    if (!what) die("give a plan code (materials-shop-teacher-paid, materials-shop-school) or a price id (pri_...)");
    if (config.paddle.env !== "sandbox" && !process.argv.includes("--production")) die(`PADDLE_ENV is ${config.paddle.env}; add --production to really charge`);
    const r = await createCheckout(pool, what.startsWith("pri_") ? { groupId, priceId: what } : { groupId, planCode: what });
    await audit(pool, { ...VIA, groupId, action: "billing.checkout", after: { plan_code: r.plan_code, price_id: r.price_id, transaction_id: r.transaction_id } });
    console.log(`plan ${r.plan_code}, price ${r.price_id}, transaction ${r.transaction_id} (${r.paddle_env})`);
    console.log(`open: ${r.checkout_url ?? "(no URL: set the default payment link in Paddle checkout settings)"}`);
  } else if (cmd === "new-teacher") {
    needGroup();
    const r = await tx(async (db) => {
      const school = (await db.query(`select s.id from school s join "group" g on g.id = s.group_id
                                       where g.id = $1 and g.kind in ('school','organisation') and not s.is_personal limit 1`, [groupId])).rows[0];
      if (!school) die("that group has no school");
      // A test account with no sign-in (no Keycloak user): it only exists to hold plans.
      const acc = (await db.query(`insert into account (keycloak_sub, username, display_name) values ($1, $2, 'Billing test teacher') returning id`,
        [randomUUID(), `billing-test-${Date.now()}`])).rows[0].id;
      const pe = (await db.query(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Test','Teacher') returning id`, [acc, groupId])).rows[0].id;
      await db.query(`insert into membership (person_id, school_id, role, status, started_at) values ($1,$2,'teacher','active',now())`, [pe, school.id]);
      const solo = await ensureSoloGroup(db, acc, { given: "Test", family: "Teacher" });
      await audit(db, { ...VIA, groupId: solo, action: "billing_test.new_teacher", targetType: "account", targetId: acc });
      return { acc, solo };
    });
    console.log(`test teacher account ${r.acc}, teaching at ${groupId}`);
    console.log(`their personal (solo) group: ${r.solo}  <- buy the teacher's own plan here`);
  } else if (cmd === "sync") {
    console.log(await syncLicencePauses(pool));
  } else if (cmd === "status") {
    needGroup();
    await status();
  } else {
    die("commands: new-group | new-teacher <school_group_id> | trial <group_id> [plan] | checkout <group_id> <plan|price_id> | status <group_id> | sync");
  }
} catch (e) {
  die(e.message);
} finally {
  await pool.end();
}
