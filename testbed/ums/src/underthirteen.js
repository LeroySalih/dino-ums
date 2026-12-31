// A child under 13 who signed up alone (Leroy, Dec 29 2026;
// docs/design/18-gdpr-sign-up.md). That breaks our terms, so a site admin
// suspends the account on the person's page, and can unsuspend it if it was a
// mistake.
//
// Sign-in stops at once, here and in every app. We send no email. After the
// right password the child sees why and whom to email (the page is Keycloak's:
// SuspendedAccountSignIn in testbed/keycloak/extension). The account, the work
// and the email address are kept for HOME_END_DAYS. If nobody unsuspends the
// account by then, runClosedAccounts (closeaccount.js) deletes it.
//
// The functions run in the caller's transaction, with Keycloak last, so that if
// it can't be reached nothing changes.
import * as keycloak from "./keycloak.js";
import { closeCheck, setLoginStatus } from "./closeaccount.js";
import { HOME_END_DAYS } from "./homeaccounts.js";
import { why } from "./why.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/** The account of a person who signed up alone, or null for anyone else. */
export async function aloneAccountOf(db, personId, { lock = false } = {}) {
  return (await db.query(
    `select a.*, p.group_id from person p join account a on a.id = p.account_id and a.self_signed_up_at is not null
      where p.id = $1${lock ? " for update of a" : ""}`, [personId])).rows[0] ?? null;
}

/** No sign-in, until unsuspendUnderThirteen; deleted HOME_END_DAYS later. */
export async function suspendUnderThirteen(db, personId, { now = new Date(), kc = keycloak } = {}) {
  const a = await aloneAccountOf(db, personId, { lock: true });
  if (!a) throw fail(404, "not_signed_up_alone", "Only an account that a pupil made alone can be suspended here");
  if (a.under_13_suspended_at) throw fail(409, "already_suspended", "This account is suspended already");
  if (a.closed_at) throw fail(409, "already_closed", "The pupil has closed this account");
  const may = await closeCheck(db, a);
  if (!may.ok) throw fail(409, may.reason, "This pupil has a place in a school, so the school decides about the account. Ask the school first");
  const deleteAfter = new Date(now.getTime() + HOME_END_DAYS * 86_400_000);
  // Tells apps to keep the work until UMS says restored or removed (docs/integration/04-api.md), and nothing about age.
  await db.query(`select set_config('ums.archive_reason', 'home_paused', true)`);
  await db.query(`update account set status = 'suspended', under_13_suspended_at = $2, closed_at = $2, delete_after = $3 where id = $1`, [a.id, now, deleteAfter]);
  await db.query(`select set_config('ums.archive_reason', '', true)`);
  await db.query(`delete from web_session where account_id = $1`, [a.id]);
  await db.query(`delete from inactive_account_flag where account_id = $1`, [a.id]); // or an older flag could delete it sooner (rule 13)
  try {
    await kc.setSuspendedUnderThirteen(a.keycloak_sub, true);
    await kc.setEnabled(a.keycloak_sub, false);
    await kc.endUserSessions(a.keycloak_sub);
  } catch (e) {
    if (a.status === "active") await kc.setEnabled(a.keycloak_sub, true).catch((x) => console.error("[under-13] switch a login back on:", why(x)));
    await kc.setSuspendedUnderThirteen(a.keycloak_sub, false).catch((x) => console.error("[under-13] take the message back:", why(x)));
    throw e;
  }
  return { account_id: a.id, group_id: a.group_id, delete_after: deleteAfter };
}

/** It was a mistake: the pupil signs in as before and finds their work. Nothing is deleted. */
export async function unsuspendUnderThirteen(db, personId, { kc = keycloak } = {}) {
  const a = await aloneAccountOf(db, personId, { lock: true });
  if (!a?.under_13_suspended_at) throw fail(409, "not_suspended", "This account isn't suspended because the pupil is under 13");
  await setLoginStatus(db, a.id, "active");
  await db.query(`update account set under_13_suspended_at = null where id = $1`, [a.id]);
  await kc.setEnabled(a.keycloak_sub, true);
  await kc.setSuspendedUnderThirteen(a.keycloak_sub, false);
  return { account_id: a.id, group_id: a.group_id };
}
