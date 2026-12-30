// Parents' own accounts, and home accounts a parent sets up for a child
// (Leroy, Dec 21 2026; GDPR design rules 5, 7, 10, 11, 13 and 25;
// docs/design/18-gdpr-sign-up.md).
//
// A parent signs up in UMS with an email address Keycloak has verified
// (/signup/parent). From their own account they can then:
//   - link to a child at a school with the school's single-use code
//     (src/parents.js, /account/link-child), one code per child; and
//   - where this installation has parent home accounts on
//     (Pupil + Parent), set up a home account for a child under 13
//     (the last steps of the sign-up wizard, src/wizard.js). Each child gets their own 'home' group: the
//     child is one person in it (capacity home_pupil, like a pupil who signed
//     up alone), the parent another with the group's owner and billing roles
//     and a guardian link, and the parent's acceptance is recorded for that
//     child (parent_acceptance, confirmed_via 'home_account'). So each child
//     has their own guardian link and agreement record. The parent gets an email
//     each time, and can end their permission: the child's sign-in stops at once
//     and the data goes 90 days later (endHomeChild, runEndedHomes).
// Anything paid for a home account is bought by the parent through Paddle
// (src/billing.js; the child's account can never start a payment).
// Home data is deleted 90 days after a paid subscription lapses, after a
// reminder email to the parent to renew or export (runHomeLapses below).
import { config } from "./config.js";
import { pool, tx } from "./db.js";
import * as keycloak from "./keycloak.js";
import { audit, ensurePerson } from "./people.js";
import { installation, requireAppFlow } from "./installation.js";
import { currentVersions, recordAcceptance } from "./legal.js";
import { RELATIONSHIPS, isPupilAccount } from "./parents.js";
import { deleteGroupsAndAccounts } from "./cleanup.js";
import { send } from "./mailer.js";
import { grantAppAccess, loginFree } from "./signup.js";
import { passwordProblem, usernameProblem } from "./selfsignup.js";
import { paddleApi } from "./paddle.js";
import { why } from "./why.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/** Home data goes this many days after a paid subscription lapses (rule 13). */
export const HOME_LAPSE_DAYS = 90;
/** And never sooner than this many days after the reminder email. */
export const HOME_REMINDER_NOTICE_DAYS = 14;

/**
 * What a parent ticks for a child's home account, and the line under the box
 * (both agreed by Leroy, Dec 28 2026). The version goes in the permission
 * record: change it whenever a word of `box` or `help` changes.
 */
export const PERMISSION = Object.freeze({
  version: "2026-12-28",
  box: "I have parental responsibility for this child, and I give permission for them to have an account and use the apps at home.",
  help: "Parental responsibility means the legal rights and duties a parent has for a child. Not every carer or step-parent has it. If you are not sure, ask someone who does to set up the account.",
});
/** What we keep, why and for how long, shown before the parent agrees (approved by Leroy, Dec 28 2026). */
export const WHAT_WE_KEEP = "We keep your child's username, a scrambled password, their work and marks, and when they sign in. We use them so that your child can learn at home. We delete them 90 days after you end your permission.";

let kcClient = keycloak;
/** Tests only: a stand-in Keycloak (null puts the real one back). */
export const _setKeycloak = (k) => { kcClient = k ?? keycloak; };

/**
 * May this account act as a parent setting up a child's home account? An adult
 * (not a pupil's account) with an email address Keycloak has said is verified.
 */
export async function verifiedParent(db, account) {
  if (!account?.email || !account.email_verified_at) return { ok: false, reason: "email_not_verified" };
  if (await isPupilAccount(db, account.id)) return { ok: false, reason: "adult_account_required" };
  return { ok: true };
}

/**
 * The problem with a child's account before it is made, or null.
 * `responsibility` is the version of the wording the parent ticked: an older
 * one doesn't count, so the record always names the words they saw.
 */
export function checkChildForm({ login, password, relationship, responsibility }) {
  const typed = usernameProblem(login) ?? passwordProblem(password, { login });
  if (typed) return typed;
  if (!RELATIONSHIPS.includes(String(relationship ?? ""))) return "Choose how you are related to the child.";
  if (responsibility !== PERMISSION.version) return "Tick the box to confirm you have parental responsibility for the child and give your permission.";
  return null;
}

/**
 * The email a parent gets each time a child's account is made with their
 * permission (rule 10), so nobody makes one in their name without them
 * knowing. No username or name in it.
 */
function childMadeText(groupId) {
  return `An account for your child was made on mr-salih.org from your parent account.\n\n`
    + `You can see your child's progress. We tell your child that.\n\n`
    + `To choose a new password for your child, or to end your permission, sign in here: ${config.publicUrl}/account/children/${groupId}\n`
    + `If you end your permission, your child's sign-in stops at once and we delete their data ${HOME_END_DAYS} days later.\n\n`
    + `If you did not do this, end the permission on that page, choose a new password for your own account, and tell us at privacy@mr-salih.org.\n\n`
    + `This is a service email about your account.\n`;
}

/**
 * A verified parent sets up a home account for their child. `versions` are the
 * Terms and Privacy versions the parent ticked (today's), `responsibility` the
 * version of the permission wording. The parent gets an email about it
 * (`emailed` says if it went). The permission record has no IP address: it
 * proves the permission without one (Leroy, Dec 28 2026). `ip` is for the
 * record of the Terms. Returns ids.
 */
export async function createHomeChild({ parent, login, password, relationship, responsibility, versions, ip = null, appCode = null, kc = kcClient, sendMail = send }) {
  const inst = installation();
  if (!inst.parentHomeAccounts) throw fail(404, "parent_home_accounts_off", "Parents can't set up home accounts here");
  await requireAppFlow(pool, "parentHomeAccounts", appCode);
  const v = await verifiedParent(pool, parent);
  if (!v.ok) throw fail(403, v.reason, v.reason === "email_not_verified"
    ? "Only a parent account with a verified email address can set up a child's account"
    : "Pupil accounts can't set up an account for a child. A parent signs in with their own account");
  const problem = checkChildForm({ login, password, relationship, responsibility });
  if (problem) throw fail(400, "bad_request", problem);
  const now = currentVersions();
  if (!versions || versions.terms !== now.terms || versions.privacy !== now.privacy) throw fail(409, "accept_current_terms", "Accept the current Terms and Privacy Statement");
  if (!(await loginFree(pool, login, kc))) throw fail(409, "login_taken", "That username is already used. Pick another.");
  const kcId = await kc.createUser({ username: login, password: { value: password } });
  let made;
  try {
    await kc.withoutAccountPages(kcId); // no page may let them add a name
    made = await tx(async (db) => {
      await requireAppFlow(db, "parentHomeAccounts", appCode); // switched off since
      const child = (await db.query(
        `insert into account (keycloak_sub, username, country_code, home_parent_account_id) values ($1,$2,$3,$4) returning *`,
        [kcId, login, inst.dataRegion, parent.id])).rows[0];
      const group = (await db.query(
        `insert into "group" (kind, name, country_code, created_by_account) values ('home', 'Home', $1, $2) returning id`,
        [inst.dataRegion, parent.id])).rows[0];
      await db.query(`insert into subscription (group_id, plan_code, status, created_by, source)
                      select $1, code, 'active', $2, 'default' from plan where is_default and active limit 1`, [group.id, parent.id]);
      const childPerson = (await db.query(`insert into person (account_id, group_id) values ($1,$2) returning id`,
        [child.id, group.id])).rows[0];
      const [first, ...rest] = String(parent.display_name ?? "").split(" ");
      const parentPerson = await ensurePerson(db, { accountId: parent.id, groupId: group.id, given: first || null, family: rest.join(" ") || null });
      for (const role of ["owner", "billing"]) await db.query(`insert into group_role (person_id, role) values ($1,$2)`, [parentPerson.id, role]);
      const g = (await db.query(
        `insert into guardianship (guardian_person_id, pupil_person_id, relationship, status, confirmed_by, confirmed_at, confirmed_via, linked_at)
         values ($1,$2,$3,'active',$1, now(), 'home_account', now()) returning id`, [parentPerson.id, childPerson.id, relationship])).rows[0];
      const rec = (await db.query(
        `insert into parent_acceptance (account_id, guardian_person_id, pupil_person_id, group_id, guardianship_id, relationship,
                                        terms_version, privacy_version, permission_version, responsibility, confirmed_via, via)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,true,'home_account',$10) returning id`,
        [parent.id, parentPerson.id, childPerson.id, group.id, g.id, relationship, versions.terms, versions.privacy, responsibility, appCode ?? "ums"])).rows[0];
      await recordAcceptance(db, { accountId: parent.id, versions, via: appCode ?? "ums", context: "home_child", ip });
      if (appCode) await grantAppAccess(db, child.id, appCode, "signup");
      await audit(db, { actorAccount: parent.id, actorPerson: parentPerson.id, capacity: "guardian", via: appCode ?? "ums", groupId: group.id,
        action: "signup.home_child", targetType: "account", targetId: child.id,
        after: { guardianship: g.id, acceptance: rec.id, relationship } });
      return { account_id: child.id, group_id: group.id, person_id: childPerson.id, guardian_person_id: parentPerson.id,
        guardianship_id: g.id, acceptance_id: rec.id, login };
    });
  } catch (e) {
    await kc.deleteUser(kcId).catch(() => {});
    throw e;
  }
  const emailed = await Promise.resolve(sendMail({ to: parent.email, subject: "An account for your child was made", text: childMadeText(made.group_id) }))
    .catch((e) => { console.error("[home] email to parent:", why(e)); return false; });
  return { ...made, emailed: emailed !== false };
}

/** The home accounts this parent set up, one per child, with plan and settings. */
export async function homeChildren(db, parentAccountId) {
  return (await db.query(
    `select g.id as group_id, ca.username, ca.id as account_id, gs.relationship, gs.linked_at,
            (select s.plan_code from subscription s where s.group_id = g.id and s.status = 'active' order by (s.scope = '*') desc, s.starts_at desc limit 1) as plan_code,
            (select s.source = 'paddle' from subscription s where s.group_id = g.id and s.status = 'active' and s.source = 'paddle' limit 1) as paid,
            g.delete_after, g.home_paused_at as paused_at
       from "group" g join person pp on pp.group_id = g.id and pp.account_id = $1
       join guardianship gs on gs.guardian_person_id = pp.id and gs.status = 'active'
       join person cp on cp.id = gs.pupil_person_id and cp.group_id = g.id
       join account ca on ca.id = cp.account_id
      where g.kind = 'home' and g.status = 'active'
      order by gs.linked_at`, [parentAccountId])).rows;
}

// --- no name typed at Keycloak (Leroy, Dec 28 2026) -----------------------------------

/**
 * Home accounts hold no name, but every Keycloak user can type one on
 * Keycloak's own account pages. New home accounts lose that right as they are
 * made; this takes it from the ones made before. Safe to run again. Names
 * already there are left alone. Returns counts only.
 */
export async function closeHomeAccountPages({ db = pool, kc = kcClient } = {}) {
  const logins = (await db.query(
    `select id, keycloak_sub from account
      where keycloak_sub is not null and (self_signed_up_at is not null or home_parent_account_id is not null) order by id`)).rows;
  let failed = 0;
  for (const a of logins) {
    try { await kc.withoutAccountPages(a.keycloak_sub); } catch (e) { failed++; console.error(`[home-pages] account ${a.id}:`, why(e)); }
  }
  return { checked: logins.length, failed };
}

/** Runs closeHomeAccountPages after UMS starts, and again every 10 minutes until every login is done. */
function startHomePagesCheck() {
  const run = async () => {
    const r = await closeHomeAccountPages().catch((e) => { console.error("[home-pages]", why(e)); return { failed: 1 }; });
    if (r.failed) setTimeout(run, 600_000).unref();
    else if (r.checked) console.log(`[home-pages] ${r.checked} home accounts can't open Keycloak's account pages`);
  };
  setTimeout(run, 20_000).unref();
}

// --- no settings (rule 5) -------------------------------------------------------------

/**
 * A home account has no leaderboards, rankings or sharing, and nobody can
 * switch them on (rule 5; the settings went on Dec 27 2026). Apps still read
 * the answer in GET /v1/me/school-settings.
 */
export const HOME_PRIVACY = Object.freeze({ leaderboards: false, rankings: false, sharing: false });

// --- the parent ends their permission (rule 10) ----------------------------------------

/** Everything about the child goes this many days after the parent ends their permission. */
export const HOME_END_DAYS = 90;

/** Home accounts this parent ended that are not deleted yet. */
export async function endedHomeChildren(db, parentAccountId) {
  return (await db.query(
    `select g.id as group_id, ca.username, ca.id as account_id, g.home_ended_at, g.delete_after, g.home_paused_at as paused_at
       from "group" g join person cp on cp.group_id = g.id
       join account ca on ca.id = cp.account_id and ca.home_parent_account_id = $1
      where g.kind = 'home' and g.home_ended_at is not null order by g.home_ended_at`, [parentAccountId])).rows;
}

/** Stops a Paddle subscription today. */
export const cancelPaddlePlan = (id) => paddleApi("POST", `/subscriptions/${id}/cancel`, { effective_from: "immediately" });

/**
 * The database part of a parent's permission ending, in the caller's
 * transaction (also when the parent closes their own account,
 * src/closeaccount.js). The caller then switches the login (keycloak_sub) off
 * and cancels the plans in `paid`.
 */
export async function markHomeEnded(db, { parentAccountId, groupId, ip = null, now = new Date() }) {
  const c = (await db.query(
    `select g.id as group_id, g.home_paused_at as paused_at, ca.id as account_id, ca.keycloak_sub, pa.email::text as parent_email, pp.id as parent_person_id, cp.id as child_person_id
       from "group" g join person cp on cp.group_id = g.id
       join account ca on ca.id = cp.account_id and ca.home_parent_account_id = $1
       join account pa on pa.id = $1 join person pp on pp.group_id = g.id and pp.account_id = pa.id
      where g.id = $2 and g.kind = 'home' and g.status = 'active' for update of g, ca`, [parentAccountId, groupId])).rows[0];
  if (!c) throw fail(404, "not_found", "No such home account");
  const deleteAfter = new Date(now.getTime() + HOME_END_DAYS * 86_400_000);
  await db.query(`update "group" set status = 'cancelled', cancelled_at = $2, home_ended_at = $2, delete_after = $3 where id = $1`, [c.group_id, now, deleteAfter]);
  await db.query(`update account set status = 'suspended' where id = $1`, [c.account_id]);
  await db.query(`delete from web_session where account_id = $1`, [c.account_id]);
  await db.query(`update guardianship set status = 'revoked' where pupil_person_id = $1 and status <> 'revoked'`, [c.child_person_id]);
  const paid = (await db.query(`select paddle_subscription_id as id from subscription where group_id = $1 and source = 'paddle' and status = 'active' and paddle_subscription_id is not null`, [c.group_id])).rows;
  await audit(db, { actorAccount: parentAccountId, actorPerson: c.parent_person_id, capacity: "guardian", via: "ums", groupId: c.group_id, ip,
    action: "home.end_permission", targetType: "account", targetId: c.account_id, after: { delete_after: deleteAfter.toISOString() } });
  return { ...c, deleteAfter, paid: paid.map((x) => x.id) };
}

/**
 * The parent who set up a child's home account ends their permission: the
 * child can't sign in from now on, here or in any app, the parent's agreement
 * record ends, and the data is deleted HOME_END_DAYS later. A paid plan is
 * cancelled at once; if Paddle can't be reached the permission still ends, and
 * `plan` says "not_cancelled" so the page can tell the parent.
 */
export async function endHomeChild({ parentAccountId, groupId, ip = null, now = new Date(), kc = kcClient, sendMail = send, cancelPlan = cancelPaddlePlan }) {
  const r = await tx(async (db) => {
    const c = await markHomeEnded(db, { parentAccountId, groupId, ip, now });
    // Last, so that if Keycloak can't be reached nothing is half done and the parent sees an error.
    await kc.setEnabled(c.keycloak_sub, false);
    await kc.endUserSessions(c.keycloak_sub);
    return c;
  });
  let plan = r.paid.length ? "cancelled" : "none";
  for (const id of r.paid) {
    try { await cancelPlan(id); } catch (e) { plan = "not_cancelled"; console.error(`[home] cancel plan for group ${r.group_id}:`, why(e)); }
  }
  await Promise.resolve(sendMail({ to: r.parent_email, subject: "You ended your permission for your child's account",
    text: `You ended your permission for a home account you set up for your child on mr-salih.org. Your child can't sign in to it any more.\n\n`
      + (r.paused_at ? `The account is paused, so we don't delete anything until the pause ends. After that we delete the account and its data, on ${r.deleteAfter.toISOString().slice(0, 10)} at the earliest.`
        : `We delete the account and its data on ${r.deleteAfter.toISOString().slice(0, 10)}.`)
      + ` Until then you can download the data: ${config.publicUrl}/account\n\n`
      + `If you did not do this, tell us at privacy@mr-salih.org.\n\nThis is a service email about your account.\n` }))
    .catch((e) => console.error("[home] email to parent:", why(e)));
  return { group_id: r.group_id, account_id: r.account_id, delete_after: r.deleteAfter, plan };
}

/** Children's home accounts runEndedHomes would delete now (group ids). */
export const endedHomes = async (db, now = new Date()) => (await db.query(`select id from "group" where kind = 'home' and home_ended_at is not null and home_paused_at is null and delete_after <= $1`, [now])).rows;

/**
 * Deletes home accounts whose parent ended their permission HOME_END_DAYS ago.
 * Always on: the parent was told it happens (UMS_HOME_LAPSE_JOBS is only about
 * lapsed plans). A paused account waits until it is restarted.
 */
export async function runEndedHomes({ now = new Date(), deleteLogin = null, log = () => {} } = {}) {
  const due = await endedHomes(pool, now);
  const deleted = [];
  for (const g of due) {
    const subs = await tx(async (db) => {
      const row = (await db.query(`select id, home_ended_at from "group" where id = $1 and home_ended_at is not null and home_paused_at is null and delete_after <= $2 for update`, [g.id, now])).rows[0];
      if (!row) return null;
      const accounts = (await db.query(
        `select a.id from person p join account a on a.id = p.account_id where p.group_id = $1 and a.home_parent_account_id is not null
            and not exists (select 1 from person o where o.account_id = a.id and o.group_id <> $1)`, [g.id])).rows.map((x) => x.id);
      await db.query(`select set_config('ums.removal_reason', 'parent_ended_permission', true)`);
      const s = await deleteGroupsAndAccounts(db, [g.id], accounts);
      await audit(db, { capacity: "system", via: "retention", groupId: g.id, action: "home.end_delete", targetType: "group", targetId: g.id,
        after: { ended_at: row.home_ended_at, logins_deleted: accounts.length } });
      return s;
    });
    if (!subs) continue;
    if (deleteLogin) for (const sub of subs) await deleteLogin(sub).catch((e) => console.error("[home] delete login:", why(e)));
    deleted.push(g.id);
    log(`home group ${g.id}: deleted ${HOME_END_DAYS} days after the parent ended their permission`);
  }
  return { deleted };
}

// --- paused while adults disagree (Leroy, Dec 28 2026) ---------------------------------

/** The home account a parent made for this person, or null: { group_id, account_id, keycloak_sub, status, paused_at, ended_at, delete_after }. */
export async function homeAccountOf(db, personId, { lock = false } = {}) {
  return (await db.query(
    `select g.id as group_id, a.id as account_id, a.keycloak_sub, a.status, g.home_paused_at as paused_at, g.home_ended_at as ended_at, g.delete_after
       from person p join "group" g on g.id = p.group_id and g.kind = 'home' join account a on a.id = p.account_id and a.home_parent_account_id is not null
      where p.id = $1${lock ? " for update of g, a" : ""}`, [personId])).rows[0] ?? null;
}

/**
 * A site admin pauses a child's home account while someone disputes the
 * permission: the child can't sign in, and nothing is deleted until
 * restartHomeChild, even if the parent ends their permission. In the caller's
 * transaction; Keycloak last, so if it can't be reached nothing changes.
 */
export async function pauseHomeChild(db, personId, { now = new Date(), kc = kcClient } = {}) {
  const h = await homeAccountOf(db, personId, { lock: true });
  if (!h) throw fail(404, "not_a_home_child", "Only a home account that a parent made for a child can be paused");
  if (h.paused_at) throw fail(409, "already_paused", "This account is already paused");
  await db.query(`update "group" set home_paused_at = $2 where id = $1`, [h.group_id, now]);
  if (h.status === "active") {
    await db.query(`select set_config('ums.archive_reason', 'home_paused', true)`); // read by the feed's trigger (migration 054)
    await db.query(`update account set status = 'suspended' where id = $1`, [h.account_id]);
    await db.query(`select set_config('ums.archive_reason', '', true)`);
  } else {
    // Already switched off (the parent ended their permission): apps still need to know to keep the work.
    await db.query(`insert into account_change (person_id, group_id, change, reason, apps) values ($1,$2,'archived','home_paused',person_apps($2,$3))`, [personId, h.group_id, h.account_id]);
  }
  await db.query(`delete from web_session where account_id = $1`, [h.account_id]);
  await kc.setEnabled(h.keycloak_sub, false);
  await kc.endUserSessions(h.keycloak_sub);
  return { group_id: h.group_id, account_id: h.account_id, paused_at: now };
}

/**
 * Ends the pause. The child can sign in again, unless the parent ended their
 * permission: then the account stays closed, and is deleted once its date has come.
 */
export async function restartHomeChild(db, personId, { kc = kcClient } = {}) {
  const h = await homeAccountOf(db, personId, { lock: true });
  if (!h) throw fail(404, "not_a_home_child", "Only a home account that a parent made for a child can be restarted");
  if (!h.paused_at) throw fail(409, "not_paused", "This account isn't paused");
  await db.query(`update "group" set home_paused_at = null where id = $1`, [h.group_id]);
  // Nobody could sign in during the pause, so it doesn't count as time unused (rule 13).
  await db.query(`delete from inactive_account_flag where account_id = $1`, [h.account_id]);
  const signIn = !h.ended_at;
  if (signIn) {
    await db.query(`update account set status = 'active' where id = $1`, [h.account_id]);
    await kc.setEnabled(h.keycloak_sub, true);
  }
  return { group_id: h.group_id, account_id: h.account_id, sign_in: signIn, delete_after: h.ended_at ? h.delete_after : null };
}

// --- 90 days after a paid subscription lapses (rule 13) -------------------------------

/**
 * Home groups whose paid subscription has lapsed: no active Paddle
 * subscription, and one that ended. Not the paused ones. Reads only. For each: when it lapsed,
 * when the data goes, whether the reminder has gone, and what is due now.
 */
export async function planHomeLapses(db, now = new Date()) {
  const rows = (await db.query(
    `select g.id as group_id, g.home_lapse_reminded_at as reminded_at,
            max(s.ends_at) as lapsed_at,
            array(select distinct a.email::text from person p join group_role r on r.person_id = p.id and r.role in ('owner','billing')
                    join account a on a.id = p.account_id where p.group_id = g.id and a.email is not null) as parent_emails,
            array(select p.account_id from person p where p.group_id = g.id
                    and not exists (select 1 from group_role r where r.person_id = p.id)
                    and not exists (select 1 from person o where o.account_id = p.account_id and o.group_id <> g.id)) as child_accounts
       from "group" g join subscription s on s.group_id = g.id and s.source = 'paddle' and s.status <> 'active' and s.ends_at is not null
      where g.kind = 'home' and g.status = 'active' and g.home_paused_at is null
        and not exists (select 1 from subscription a where a.group_id = g.id and a.source = 'paddle' and a.status = 'active')
      group by g.id
     having max(s.ends_at) <= $1`, [now])).rows;
  const day = 86_400_000;
  return rows.map((r) => {
    const lapsed = new Date(r.lapsed_at);
    const reminded = r.reminded_at && new Date(r.reminded_at) >= lapsed ? new Date(r.reminded_at) : null;
    const deleteAfter = new Date(Math.max(lapsed.getTime() + HOME_LAPSE_DAYS * day, reminded ? reminded.getTime() + HOME_REMINDER_NOTICE_DAYS * day : 0));
    return { group_id: r.group_id, lapsed_at: lapsed.toISOString(), reminded_at: reminded?.toISOString() ?? null,
      delete_after: reminded ? deleteAfter.toISOString() : null, parent_emails: r.parent_emails, child_accounts: r.child_accounts,
      due: !reminded ? "reminder" : deleteAfter <= now ? "delete" : "wait" };
  });
}

/**
 * The reminder to renew or export, to the parent. Service email only: the
 * link needs sign-in, and no child's name is in it.
 */
function reminderText(p) {
  const until = new Date(new Date(p.lapsed_at).getTime() + HOME_LAPSE_DAYS * 86_400_000).toISOString().slice(0, 10);
  return `The paid plan for a home account you set up on mr-salih.org has ended.\n\n`
    + `To keep the account and its work, renew the plan, or download the work, by ${until}. After that date the account and everything in it are deleted.\n\n`
    + `Sign in to see it: ${config.publicUrl}/account\n\nThis is a service email about your account.`;
}

/**
 * Sends due reminders and deletes home groups whose time is over.
 * mode: "off" does nothing, "preview" (the default, UMS_HOME_LAPSE_JOBS) only
 * reports, "on" sends and deletes. Returns what it did (or would do).
 */
export async function runHomeLapses({ tx: run = tx, mode = config.homeLapseJobs ?? "preview", now = new Date(), sendMail = send, deleteLogin = null, log = () => {} } = {}) {
  if (mode === "off") return { mode, reminded: [], deleted: [], waiting: 0 };
  const plan = await run((db) => planHomeLapses(db, now));
  const reminded = [], deleted = [];
  for (const p of plan) {
    if (p.due === "reminder") {
      if (mode !== "on") { reminded.push({ group_id: p.group_id, preview: true }); continue; }
      for (const to of p.parent_emails) await sendMail({ to, subject: "A home account's paid plan has ended", text: reminderText(p) }).catch(() => {});
      await run(async (db) => {
        await db.query(`update "group" set home_lapse_reminded_at = $2 where id = $1`, [p.group_id, now]);
        await audit(db, { capacity: "system", via: "retention", groupId: p.group_id, action: "home.lapse_reminder", targetType: "group", targetId: p.group_id,
          after: { lapsed_at: p.lapsed_at, emails: p.parent_emails.length } });
      });
      reminded.push({ group_id: p.group_id });
      log(`home group ${p.group_id}: reminder sent`);
    } else if (p.due === "delete") {
      if (mode !== "on") { deleted.push({ group_id: p.group_id, preview: true }); continue; }
      const subs = await run(async (db) => {
        // Re-check under a lock: the parent may have renewed.
        await db.query(`select id from "group" where id = $1 for update`, [p.group_id]);
        const again = (await planHomeLapses(db, now)).find((x) => x.group_id === p.group_id);
        if (again?.due !== "delete") return null;
        const s = await deleteGroupsAndAccounts(db, [p.group_id], p.child_accounts);
        await audit(db, { capacity: "system", via: "retention", groupId: p.group_id, action: "home.lapse_delete", targetType: "group", targetId: p.group_id,
          after: { lapsed_at: p.lapsed_at, reminded_at: p.reminded_at, logins_deleted: p.child_accounts.length } });
        return s;
      });
      if (!subs) continue;
      if (deleteLogin) for (const sub of subs) await deleteLogin(sub).catch(() => {});
      deleted.push({ group_id: p.group_id });
      log(`home group ${p.group_id}: deleted ${HOME_LAPSE_DAYS} days after its plan lapsed`);
    }
  }
  return { mode, reminded, deleted, waiting: plan.filter((p) => p.due === "wait").length };
}

/** Runs runEndedHomes and runHomeLapses with the retention sweep's timing, and closeHomeAccountPages once. */
export function startHomeLapseSweep({ deleteLogin }) {
  startHomePagesCheck();
  const ended = () => runEndedHomes({ deleteLogin, log: (m) => console.log(`[home-end] ${m}`) }).catch((e) => console.error("[home-end] sweep failed:", why(e)));
  setTimeout(ended, 40_000).unref();
  setInterval(ended, config.retention.sweepHours * 3600_000).unref();
  if ((config.homeLapseJobs ?? "preview") === "off") return;
  const go = () => runHomeLapses({ deleteLogin, log: (m) => console.log(`[home-lapse] ${m}`) })
    .then((r) => { if (r.mode === "preview" && (r.reminded.length || r.deleted.length)) console.log(`[home-lapse] preview: ${r.reminded.length} reminders and ${r.deleted.length} deletions are due (UMS_HOME_LAPSE_JOBS=on to do them)`); })
    .catch((e) => console.error("[home-lapse] sweep failed:", why(e)));
  setTimeout(go, 45_000).unref();
  setInterval(go, config.retention.sweepHours * 3600_000).unref();
}

// --- older pupils (rule 10) ----------------------------------------------------------

/**
 * UMS holds no ages (rule 2), so school pupils count as older pupils (the
 * older-pupil notice, and any setting a pupil may turn on themselves) from
 * this year group, when every pupil is 13 or over (Leroy, Dec 2026).
 */
export const OLDER_PUPIL_FROM_YEAR = 9;

/**
 * Is this person an older pupil? A school pupil: from Year 9 (their own year
 * group, else their class's). A pupil who signed up alone passed the 13+ check.
 * A child a parent set up at home: no (they are under 13). Unknown year: no.
 */
export async function isOlderPupil(db, personId) {
  const r = (await db.query(
    `select a.self_signed_up_at is not null as self, a.home_parent_account_id is not null as home_child,
            (select kind from "group" where id = p.group_id) = 'no_school' as no_school,
            greatest(
              (select max(m.year_group) from membership m where m.person_id = p.id and m.role = 'pupil' and m.status = 'active'),
              (select max(c.year_group) from class_member cm join class c on c.id = cm.class_id
                where cm.person_id = p.id and cm.role = 'pupil' and cm.status = 'active' and c.status = 'active')) as year
       from person p join account a on a.id = p.account_id where p.id = $1`, [personId])).rows[0];
  // Nobody knows the age of a pupil in a class without a school: a young child (rule 25).
  if (!r || r.home_child || r.no_school) return false;
  if (r.self) return true;
  return r.year != null && Number(r.year) >= OLDER_PUPIL_FROM_YEAR;
}
