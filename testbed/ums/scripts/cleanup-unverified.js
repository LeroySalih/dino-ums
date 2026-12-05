// Removes the solo teacher spaces and personal groups left from self-service
// sign-up (Leroy, Dec 5, 2026: no personal data outside schools). See
// src/cleanup.js for exactly what goes. Run on the server:
//
//   docker compose exec ums node scripts/cleanup-unverified.js             preview, changes nothing
//   docker compose exec ums node scripts/cleanup-unverified.js --confirm   do it
//   ... --json                                                             preview as JSON
//
// Take a backup first (deploy/scripts/backup-now.sh). People are shown only as
// id + first name + family initial.
import { pool, tx } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { config } from "../src/config.js";
import { paddleApi, paddleConfigured } from "../src/paddle.js";
import * as keycloak from "../src/keycloak.js";
import { applyCleanup, planCleanup } from "../src/cleanup.js";

const args = process.argv.slice(2);
const confirm = args.includes("--confirm");
const asJson = args.includes("--json");
const paddleEnv = paddleConfigured() ? config.paddle.env : null;

function show(p) {
  if (asJson) return console.log(JSON.stringify(p, null, 2));
  const r = p.removes;
  console.log(`\nSolo teacher / personal groups: ${r.groups}  (people ${r.people}, classes ${r.classes}, class places ${r.class_places})`);
  for (const g of p.groups) {
    console.log(`  ${g.id}  ${g.kind.padEnd(12)} owner ${g.owner ?? "-"}  people ${g.people}  classes ${g.classes}  pupils ${g.pupil_places}  made ${g.created_at.toISOString().slice(0, 10)}`);
  }
  if (p.subscriptions.length) {
    console.log(`\nBilling on those groups (removed with them):`);
    for (const s of p.subscriptions) {
      console.log(`  ${s.group_id}  ${s.plan_code}  ${s.status}${s.is_trial ? " trial" : ""}  ${s.source}${s.paddle_subscription_id ? `  ${s.paddle_subscription_id} (${s.paddle_status ?? "?"})` : ""}`);
    }
  }
  if (p.paddle_to_cancel.length) console.log(`\nPaddle subscriptions to cancel first (${paddleEnv ?? "Paddle not set up"}): ${p.paddle_to_cancel.join(", ")}`);
  console.log(`\nLogins:`);
  for (const a of p.accounts) console.log(`  ${a.id}  ${a.name ?? "-"}  ${a.sign_in}  -> ${a.action}`);
  console.log(`\nAlso removed: memberships ${r.memberships}, guardian links ${r.guardian_links}, invitations ${r.invitations}, `
    + `activity events ${r.activity_events}, trial claims ${r.trial_claims}, licence pauses ${r.licence_pauses}, logins ${r.logins}.`);
  if (p.kept_unverified_schools.length) {
    console.log(`\nKept (not verified yet; no classes, joining or invitations until verified):`);
    for (const s of p.kept_unverified_schools) console.log(`  ${s.id}  ${s.name}  ${s.verification}  memberships ${s.memberships}  classes ${s.classes}`);
  }
  if (p.blockers.length) console.log(`\nBLOCKED:\n  ${p.blockers.join("\n  ")}`);
}

try {
  await migrate({ log: () => {} });
  if (!confirm) {
    show(await tx((db) => planCleanup(db, { paddleEnv })));
    if (!asJson) console.log(`\nPreview only. Nothing changed. Run again with --confirm to remove the above.`);
  } else {
    const done = await tx((db) => applyCleanup(db, { paddleEnv,
      cancelPaddle: (id) => paddleApi("POST", `/subscriptions/${id}/cancel`, { effective_from: "immediately" }) }));
    show(done);
    let failed = 0;
    for (const sub of done.keycloak_subs) {
      try { await keycloak.deleteUser(sub); } catch (e) {
        if (!/404/.test(e.message)) { failed++; console.error(`  Keycloak user ${sub}: ${e.message}`); }
      }
    }
    console.log(`\nDone. Removed ${done.removes.groups} group(s), ${done.removes.people} people and ${done.removes.logins} login(s).`
      + (failed ? ` ${failed} Keycloak user(s) could not be deleted (listed above): delete them in the Keycloak admin console.` : ""));
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
