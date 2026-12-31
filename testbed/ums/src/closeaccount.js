// People at home close their own account (Leroy, Dec 27 2026;
// docs/design/18-gdpr-sign-up.md): a parent, or a pupil who signed up alone.
// Sign-in stops at once, here and in every app, and everything is deleted
// HOME_END_DAYS later. A parent's home children end with it: a home account for
// a child exists only with a parent's permission (rule 10).
//
// Not for anyone with a place in a school: the school decides about those
// accounts. Not for a child a parent set up: the parent ends their permission.
import { config } from "./config.js";
import { pool, tx } from "./db.js";
import * as keycloak from "./keycloak.js";
import { audit } from "./people.js";
import { deleteGroupsAndAccounts } from "./cleanup.js";
import { removePerson } from "./removal.js";
import { HOME_END_DAYS, cancelPaddlePlan, homeChildren, markHomeEnded } from "./homeaccounts.js";
import { isHomeUser } from "./legal.js";
import { send } from "./mailer.js";
import { why } from "./why.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

let kcClient = keycloak;
/** Tests only: a stand-in Keycloak (null puts the real one back). */
export const _setKeycloak = (k) => { kcClient = k ?? keycloak; };

/** May this account close itself? { ok, reason, pupil, children } */
export async function closeCheck(db, account) {
  if (account.is_platform_admin) return { ok: false, reason: "site_admin" };
  if (account.home_parent_account_id) return { ok: false, reason: "parent_decides" };
  const place = (await db.query(
    `select g.kind from person p join membership m on m.person_id = p.id join "group" g on g.id = p.group_id
      where p.account_id = $1 and m.status in ('pending','invited','active','suspended')
     union all
     select g.kind from person p join group_role r on r.person_id = p.id join "group" g on g.id = p.group_id
      where p.account_id = $1 and g.kind <> 'home'`, [account.id])).rows;
  // A teacher's classes without a school (PR 119) are theirs to delete, on their own page.
  if (place.length) return { ok: false, reason: place.every((x) => x.kind === "no_school") ? "own_classes" : "in_a_school" };
  if (!(await isHomeUser(db, account.id))) return { ok: false, reason: "not_a_home_account" };
  return { ok: true, reason: null, pupil: Boolean(account.self_signed_up_at), children: await homeChildren(db, account.id) };
}

/**
 * Closes the account. Keycloak is changed last, inside the transaction, so if
 * it can't be reached nothing is closed and the person sees an error. A paid
 * plan is cancelled afterwards; `plan` says "not_cancelled" if that failed.
 */
export async function closeAccount({ accountId, ip = null, now = new Date(), kc = kcClient, sendMail = send, cancelPlan = cancelPaddlePlan }) {
  const r = await tx(async (db) => {
    const a = (await db.query(`select * from account where id = $1 and status = 'active' for update`, [accountId])).rows[0];
    if (!a) throw fail(404, "not_found", "No such account");
    const may = await closeCheck(db, a);
    if (!may.ok) throw fail(403, may.reason, "This account can't be closed here");
    const deleteAfter = new Date(now.getTime() + HOME_END_DAYS * 86_400_000);
    const children = [];
    for (const c of may.children) children.push(await markHomeEnded(db, { parentAccountId: a.id, groupId: c.group_id, ip, now }));
    // Children at a school: only the link ends, their accounts are the school's.
    await db.query(`update guardianship set status = 'revoked' where status <> 'revoked' and guardian_person_id in (select id from person where account_id = $1)`, [a.id]);
    const own = (await db.query(
      `select s.paddle_subscription_id as id from subscription s join "group" g on g.id = s.group_id and g.kind = 'home' and g.status = 'active'
        where s.source = 'paddle' and s.status = 'active' and s.paddle_subscription_id is not null
          and exists (select 1 from person p where p.group_id = g.id and p.account_id = $1)`, [a.id])).rows.map((x) => x.id);
    await db.query(`update account set status = 'suspended', closed_at = $2, delete_after = $3 where id = $1`, [a.id, now, deleteAfter]);
    await db.query(`delete from web_session where account_id = $1`, [a.id]);
    await audit(db, { actorAccount: a.id, capacity: "self", via: "ums", ip, action: "account.close", targetType: "account", targetId: a.id,
      after: { delete_after: deleteAfter.toISOString(), children: children.length } });
    const off = [];
    try {
      for (const { keycloak_sub: sub, paused_at: paused } of [...children, a]) {
        if (!paused) off.push(sub); // a paused child's login was off already, and stays off
        await kc.setEnabled(sub, false);
        await kc.endUserSessions(sub);
      }
    } catch (e) {
      // Nothing is closed: the logins already switched off go back on.
      for (const sub of off) await kc.setEnabled(sub, true).catch((x) => console.error("[close] switch a login back on:", why(x)));
      throw e;
    }
    return { email: a.email, deleteAfter, children: children.length, paused: children.some((c) => c.paused_at), paid: [...children.flatMap((c) => c.paid), ...own] };
  });
  let plan = r.paid.length ? "cancelled" : "none";
  for (const id of r.paid) {
    try { await cancelPlan(id); } catch (e) { plan = "not_cancelled"; console.error(`[close] cancel plan ${id}:`, why(e)); }
  }
  if (r.email) {
    await Promise.resolve(sendMail({ to: r.email, subject: "You closed your mr-salih.org account",
      text: `You closed your mr-salih.org account. You can't sign in to it any more, here or in our apps.\n\n`
        + (r.children ? `The home accounts you set up for your children are closed too.\n\n` : "")
        + `We delete ${r.children ? "the accounts and everything in them" : "the account and everything in it"} on ${r.deleteAfter.toISOString().slice(0, 10)}${r.paused ? ", or later if a child's account is still paused then" : ""}. Until then you can ask us for a copy.\n\n`
        + `If you did not do this, tell us at ${config.privacyEmail}.\n\nThis is a service email about your account.\n` }))
      .catch((e) => console.error("[close] email:", why(e)));
  }
  return { delete_after: r.deleteAfter, children: r.children, paused: r.paused, plan };
}

/** Accounts runClosedAccounts would delete now (ids). */
export const closedHomeAccounts = async (db, now = new Date()) => (await db.query(
  `select id from account a where closed_at is not null and status = 'suspended' and delete_after <= $1
      and not exists (select 1 from account c where c.home_parent_account_id = a.id)
      and not exists (select 1 from person p join "group" g on g.id = p.group_id and g.kind = 'no_school' where p.account_id = a.id)`, [now])).rows;

/**
 * Deletes accounts closed HOME_END_DAYS ago (or suspended then because the child
 * is under 13: src/underthirteen.js), with their home group and what is
 * left of them elsewhere (a parent's record at a child's school). A parent's
 * account waits until the children's accounts have gone (runEndedHomes), so also
 * while one of them is paused. A teacher
 * without a school closes theirs elsewhere, and goes with their pupils (src/noschool.js).
 */
export async function runClosedAccounts({ now = new Date(), deleteLogin = null, log = () => {} } = {}) {
  const due = await closedHomeAccounts(pool, now);
  const deleted = [];
  for (const { id } of due) {
    try {
      const subs = await tx(async (db) => {
        const a = (await db.query(`select id, keycloak_sub, closed_at from account where id = $1 and closed_at is not null and status = 'suspended' and delete_after <= $2 for update`, [id, now])).rows[0];
        if (!a) return null;
        if ((await db.query(`select 1 from account where home_parent_account_id = $1 limit 1`, [id])).rowCount) return null;
        await db.query(`select set_config('ums.removal_reason', 'account_closed', true)`);
        const homes = (await db.query(`select g.id from "group" g join person p on p.group_id = g.id where p.account_id = $1 and g.kind = 'home'`, [id])).rows.map((x) => x.id);
        await deleteGroupsAndAccounts(db, homes, []);
        const people = (await db.query(`select id from person where account_id = $1`, [id])).rows;
        for (const p of people) await removePerson(db, p.id, { deleteLogin: async () => {}, reason: "account_closed" });
        await deleteGroupsAndAccounts(db, [], [id]);
        await audit(db, { capacity: "system", via: "retention", action: "account.close_delete", targetType: "account", targetId: id, after: { closed_at: a.closed_at } });
        return [a.keycloak_sub];
      });
      if (!subs) continue;
      if (deleteLogin) for (const sub of subs) await deleteLogin(sub).catch((e) => console.error("[close] delete login:", why(e)));
      deleted.push(id);
      log(`account ${id}: deleted ${HOME_END_DAYS} days after it was closed or suspended`);
    } catch (e) {
      console.error(`[close] delete account ${id}:`, why(e));
    }
  }
  return { deleted };
}

/** A site admin switches a login off or on. Back on, an account its owner closed is no longer due to be deleted. */
export async function setLoginStatus(db, accountId, status) {
  if (status === "active") await db.query(`update account set status = 'active', closed_at = null, delete_after = null where id = $1`, [accountId]);
  else await db.query(`update account set status = $2 where id = $1`, [accountId, status]);
}

/** Always on: the person was told it happens. Starts after the first runEndedHomes. */
export function startClosedAccountSweep({ deleteLogin }) {
  const go = () => runClosedAccounts({ deleteLogin, log: (m) => console.log(`[close] ${m}`) }).catch((e) => console.error("[close] sweep failed:", why(e)));
  setTimeout(go, 60_000).unref();
  setInterval(go, config.retention.sweepHours * 3600_000).unref();
}
