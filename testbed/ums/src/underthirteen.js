// A child under 13 who signed up alone (design rules 10, 13 and 29; Leroy,
// Dec 29 2026; docs/design/18-gdpr-sign-up.md).
//
// A site admin closes the account on the person's page. Sign-in stops at once,
// here and in every app. We send no email and delete the child's address
// straight away. After the right username and password the child sees why, and
// that a parent can ask us to move their work (the page is Keycloak's:
// ClosedAccountSignIn in testbed/keycloak/extension). ASK_DAYS later the
// account is deleted (runClosedAccounts, src/closeaccount.js), unless a site
// admin noted that a parent asked.
//
// The functions run in the caller's transaction, with Keycloak last, so that if
// it can't be reached nothing changes.
import * as keycloak from "./keycloak.js";
import { closeCheck, setLoginStatus } from "./closeaccount.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const DAY = 86_400_000;

/** A parent has this many days to ask for the child's work to be moved. */
export const ASK_DAYS = 30;

/** The last day a parent can ask (as 2027-01-28, UTC), and when the account goes: once that day is over. */
export function askBy(now = new Date()) {
  const day = new Date(now.getTime() + ASK_DAYS * DAY).toISOString().slice(0, 10);
  return { day, deleteAfter: new Date(Date.parse(day) + DAY) };
}

/** The account of a person who signed up alone, or null for anyone else. */
export async function aloneAccountOf(db, personId, { lock = false } = {}) {
  return (await db.query(
    `select a.*, p.group_id from person p join account a on a.id = p.account_id and a.self_signed_up_at is not null
      where p.id = $1${lock ? " for update of a" : ""}`, [personId])).rows[0] ?? null;
}

async function closedAccount(db, personId) {
  const a = await aloneAccountOf(db, personId, { lock: true });
  if (a?.close_reason !== "under_13") throw fail(409, "not_closed", "This account wasn't closed because the child is under 13");
  return a;
}

/** Closes it: no sign-in, no email address, deleted ASK_DAYS later. */
export async function closeUnderThirteen(db, personId, { now = new Date(), kc = keycloak } = {}) {
  const a = await aloneAccountOf(db, personId, { lock: true });
  if (!a) throw fail(404, "not_signed_up_alone", "Only an account that a pupil made alone can be closed here");
  if (a.closed_at) throw fail(409, "already_closed", "This account is closed already");
  const may = await closeCheck(db, a);
  if (!may.ok) throw fail(409, may.reason, "This pupil has a place in a school, so the school decides about the account. Ask the school first");
  const { day, deleteAfter } = askBy(now);
  await db.query(
    `update account set status = 'suspended', closed_at = $2, delete_after = $3, close_reason = 'under_13', move_asked_at = null, email = null, email_verified_at = null
      where id = $1`, [a.id, now, deleteAfter]);
  await db.query(`delete from web_session where account_id = $1`, [a.id]);
  await db.query(`delete from signup_wizard where account_id = $1`, [a.id]); // may still hold the address
  try {
    await kc.setClosedUnderThirteen(a.keycloak_sub, day);
    await kc.setEnabled(a.keycloak_sub, false);
    await kc.endUserSessions(a.keycloak_sub);
    await kc.setEmail(a.keycloak_sub, null); // last: it is the one step that can't be taken back
  } catch (e) {
    if (a.status === "active") await kc.setEnabled(a.keycloak_sub, true).catch((x) => console.error("[under-13] switch a login back on:", x.message));
    await kc.setClosedUnderThirteen(a.keycloak_sub, null).catch((x) => console.error("[under-13] take the message back:", x.message));
    throw e;
  }
  return { account_id: a.id, group_id: a.group_id, ask_by: day, delete_after: deleteAfter };
}

/** A parent asked for the work to be moved (true), so nothing is deleted; or no longer (false). */
export async function setMoveAsked(db, personId, asked, { now = new Date() } = {}) {
  const a = await closedAccount(db, personId);
  await db.query(`update account set move_asked_at = $2 where id = $1`, [a.id, asked ? now : null]);
  return { account_id: a.id, group_id: a.group_id, move_asked: asked, delete_after: a.delete_after };
}

/** Closed by mistake: the pupil can sign in again. The email address is gone for good. */
export async function reopenUnderThirteen(db, personId, { kc = keycloak } = {}) {
  const a = await closedAccount(db, personId);
  await setLoginStatus(db, a.id, "active");
  await kc.setEnabled(a.keycloak_sub, true);
  await kc.setClosedUnderThirteen(a.keycloak_sub, null);
  return { account_id: a.id, group_id: a.group_id };
}
