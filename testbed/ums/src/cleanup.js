// One-off cleanup after "schools only" (Leroy, Dec 5, 2026): UMS keeps no
// personal data outside schools, so the solo teacher spaces (and personal
// groups) that self-service sign-up made are removed, with everyone and
// everything in them.
//
//   planCleanup(db)                       what would go; changes nothing
//   applyCleanup(db, { cancelPaddle })    does it, in the caller's transaction
//
// Run through scripts/cleanup-unverified.js (preview by default, --confirm to
// do it). What goes, for every group of kind solo_teacher or personal:
//   the group, its hidden personal school, classes, class places,
//   memberships, people, group roles, invitations, guardian links, activity
//   events, subscriptions, trial claims and licence pauses.
// A login (account + Keycloak user) goes only when it has no person left
// anywhere else; a teacher who is also in a school keeps their login and their
// school. A platform admin's login is always kept.
// Paddle subscriptions on those groups are cancelled first, in the SANDBOX
// only; with live Paddle it refuses and lists them, so nothing live is touched.
// The audit log is kept (ids and counts only). Unverified schools are listed
// but kept: they are waiting for Leroy's check.

import { audit } from "./people.js";

const LEFTOVER = `kind in ('solo_teacher','personal')`;
const LIVE_PADDLE = ["active", "trialing", "past_due", "paused"];

/** What the cleanup would remove. Reads only. */
export async function planCleanup(db, { paddleEnv = null } = {}) {
  const groups = (await db.query(
    `select g.id, g.kind, g.status, g.created_at,
            (select count(*) from person p where p.group_id = g.id)::int as people,
            (select count(*) from class c where c.group_id = g.id)::int as classes,
            (select count(*) from class_member cm join class c on c.id = cm.class_id where c.group_id = g.id and cm.role = 'pupil')::int as pupil_places,
            (select short_name(p.given_name, p.family_name) from person p join group_role gr on gr.person_id = p.id and gr.role = 'owner'
              where p.group_id = g.id order by p.created_at limit 1) as owner
       from "group" g where g.${LEFTOVER} order by g.created_at`)).rows;
  const ids = groups.map((g) => g.id);

  const subscriptions = (await db.query(
    `select s.group_id, s.plan_code, s.status, s.source, s.is_trial, s.paddle_subscription_id, s.paddle_status
       from subscription s where s.group_id = any($1::uuid[]) and (s.source <> 'default' or s.status = 'active')
      order by s.group_id, s.starts_at`, [ids])).rows.filter((s) => s.source !== "default");
  const paddleToCancel = [...new Set(subscriptions
    .filter((s) => s.paddle_subscription_id && s.status === "active" && LIVE_PADDLE.includes(s.paddle_status ?? "active"))
    .map((s) => s.paddle_subscription_id))];

  // Logins: every account with a person in these groups.
  const accounts = (await db.query(
    `select a.id, a.is_platform_admin,
            case when a.username is not null and a.email is null then 'username' else 'email' end as sign_in,
            (select count(*) from person p2 join "group" g2 on g2.id = p2.group_id where p2.account_id = a.id and not g2.${LEFTOVER})::int as other_people,
            (select string_agg(distinct short_name(p.given_name, p.family_name), ', ') from person p where p.account_id = a.id) as name
       from account a where a.id in (select account_id from person where group_id = any($1::uuid[]))
      order by a.created_at`, [ids])).rows.map((a) => ({
    ...a, action: a.other_people > 0 ? "keep (has a school)" : a.is_platform_admin ? "keep (platform admin)" : "delete",
  }));

  const counts = (await db.query(
    `with p as (select id from person where group_id = any($1::uuid[]))
     select (select count(*) from class_member cm join class c on c.id = cm.class_id where c.group_id = any($1::uuid[]))::int as class_places,
            (select count(*) from membership where person_id in (select id from p))::int as memberships,
            (select count(*) from guardianship where guardian_person_id in (select id from p) or pupil_person_id in (select id from p))::int as guardian_links,
            (select count(*) from invitation where group_id = any($1::uuid[]))::int as invitations,
            (select count(*) from activity_event where group_id = any($1::uuid[]) or person_id in (select id from p))::int as activity_events,
            (select count(*) from trial_claim where group_id = any($1::uuid[]))::int as trial_claims,
            (select count(*) from licence_pause where teacher_group_id = any($1::uuid[]))::int as licence_pauses`, [ids])).rows[0];

  const unverifiedSchools = (await db.query(
    `select s.id, s.name, s.verification, s.group_id,
            (select count(*) from membership m where m.school_id = s.id)::int as memberships,
            (select count(*) from class c where c.school_id = s.id)::int as classes
       from school s where not s.is_personal and s.verification <> 'verified' order by s.name`)).rows;

  const blockers = [];
  if (paddleToCancel.length && paddleEnv !== "sandbox") {
    blockers.push(paddleEnv === "production"
      ? `Live Paddle subscriptions on these groups (${paddleToCancel.join(", ")}). Cancel them in Paddle first; this script only cancels sandbox ones.`
      : `Paddle subscriptions to cancel (${paddleToCancel.join(", ")}) but Paddle is not set up here (PADDLE_API_KEY, PADDLE_ENV=sandbox).`);
  }

  return {
    groups, subscriptions, paddle_to_cancel: paddleToCancel, accounts,
    removes: { groups: groups.length, people: groups.reduce((n, g) => n + g.people, 0), classes: groups.reduce((n, g) => n + g.classes, 0),
      logins: accounts.filter((a) => a.action === "delete").length, ...counts },
    kept_unverified_schools: unverifiedSchools,
    blockers, can_apply: blockers.length === 0,
  };
}

/**
 * Removes everything planCleanup lists. Call inside a transaction.
 * cancelPaddle(subscriptionId) is called first for each sandbox subscription.
 * Returns the plan plus the Keycloak ids of logins whose UMS account went:
 * delete those from Keycloak after the transaction commits.
 */
export async function applyCleanup(db, { paddleEnv = null, cancelPaddle = null, actor = null } = {}) {
  const plan = await planCleanup(db, { paddleEnv });
  if (!plan.can_apply) throw Object.assign(new Error(`Not cleaned up: ${plan.blockers.join(" ")}`), { status: 409, code: "cannot_clean_up", plan });
  for (const id of plan.paddle_to_cancel) {
    if (!cancelPaddle) throw new Error("cancelPaddle is required");
    await cancelPaddle(id);
  }
  const G = plan.groups.map((g) => g.id);
  const A = plan.accounts.filter((a) => a.action === "delete").map((a) => a.id);
  const subs = await deleteGroupsAndAccounts(db, G, A);

  await audit(db, { actorAccount: actor, capacity: "platform_admin", via: "cleanup-unverified", action: "cleanup.schools_only",
    after: { ...plan.removes, paddle_cancelled: plan.paddle_to_cancel.length } });
  return { ...plan, keycloak_subs: subs };
}

/**
 * Deletes groups G with everything in them, then accounts A. The audit log is
 * kept. Returns the Keycloak ids of the deleted accounts: delete those from
 * Keycloak after the transaction commits. Also used by src/retention.js.
 */
export async function deleteGroupsAndAccounts(db, G, A) {
  const q = (sql, params = [G]) => db.query(sql, params);
  const P = (await q(`select id from person where group_id = any($1::uuid[])`)).rows.map((r) => r.id);
  const pq = (sql) => db.query(sql, [P]);

  // Links to these people from rows that stay.
  await pq(`update membership set decided_by = null where decided_by = any($1::uuid[])`);
  await pq(`update class_member set added_by = null where added_by = any($1::uuid[])`);
  await pq(`update guardianship set confirmed_by = null where confirmed_by = any($1::uuid[])`);
  await pq(`update class set created_by = null where created_by = any($1::uuid[])`);
  await pq(`update invitation set invited_by = null where invited_by = any($1::uuid[])`);
  await pq(`update invitation set accepted_person_id = null where accepted_person_id = any($1::uuid[])`);
  await pq(`update person set previous_person_id = null where previous_person_id = any($1::uuid[])`);

  await pq(`delete from guardianship where guardian_person_id = any($1::uuid[]) or pupil_person_id = any($1::uuid[])`);
  await q(`delete from class_member where class_id in (select id from class where group_id = any($1::uuid[]))`);
  await pq(`delete from class_member where person_id = any($1::uuid[])`);
  await q(`delete from signup_session where invitation_id in (select id from invitation where group_id = any($1::uuid[]))`);
  await pq(`delete from signup_session where invitation_id in (select id from invitation where pupil_person_id = any($1::uuid[]))`);
  await q(`delete from invitation where group_id = any($1::uuid[])`);
  await pq(`delete from invitation where pupil_person_id = any($1::uuid[])`);
  await q(`delete from class where group_id = any($1::uuid[])`);
  await q(`delete from membership where school_id in (select id from school where group_id = any($1::uuid[]))`);
  await pq(`delete from membership where person_id = any($1::uuid[])`);
  await q(`delete from school_sign_in_method where school_id in (select id from school where group_id = any($1::uuid[]))`);
  await pq(`delete from group_role where person_id = any($1::uuid[])`);
  await q(`delete from activity_event where group_id = any($1::uuid[])`);
  await pq(`delete from activity_event where person_id = any($1::uuid[])`);
  await q(`delete from licence_pause where teacher_group_id = any($1::uuid[]) or covering_group_id = any($1::uuid[])`);
  await q(`delete from trial_claim where group_id = any($1::uuid[])`);
  await q(`delete from subscription where group_id = any($1::uuid[])`);
  // School agreements, apps and checks (migration 011), and later tables, if present.
  const has = async (t) => Boolean((await db.query(`select to_regclass($1) as t`, [t])).rows[0].t);
  if (await has("school_agreement")) {
    await pq(`update school_agreement set signer_person_id = null where signer_person_id = any($1::uuid[])`);
    // Agreement records stay 6 years after they end (rule 25; src/retentionjobs.js deletes them then).
    await q(`update school_agreement set group_id = null, ended_at = coalesce(ended_at, now()),
               ended_reason = coalesce(ended_reason, 'school deleted') where group_id = any($1::uuid[])`);
    await q(`delete from school_email_check where school_id in (select id from school where group_id = any($1::uuid[]))`);
  }
  if (await has("data_export")) {
    await q(`delete from data_export where group_id = any($1::uuid[])`);
    await pq(`delete from data_export where person_id = any($1::uuid[])`);
  }
  if (await has("account_notice")) {
    await pq(`update account_notice set actor_person_id = null where actor_person_id = any($1::uuid[])`);
    await pq(`delete from account_notice where person_id = any($1::uuid[])`);
  }
  // Deleting a person writes a 'removed' row to the apps' feed (migration 027), which reads the
  // school's switched-on apps: so the school's apps go only after its people.
  await pq(`delete from person where id = any($1::uuid[])`);
  if (await has("school_app")) await q(`delete from school_app where school_id in (select id from school where group_id = any($1::uuid[]))`);
  await q(`delete from school where group_id = any($1::uuid[])`);
  await q(`delete from "group" where id = any($1::uuid[])`);

  const subs = (await db.query(`select keycloak_sub from account where id = any($1::uuid[]) and keycloak_sub is not null`, [A])).rows.map((r) => r.keycloak_sub);
  const aq = (sql) => db.query(sql, [A]);
  await aq(`delete from licence_pause where account_id = any($1::uuid[])`);
  await aq(`update "group" set created_by_account = null where created_by_account = any($1::uuid[])`);
  await aq(`update school set verified_by = null where verified_by = any($1::uuid[])`);
  await aq(`update subscription set created_by = null where created_by = any($1::uuid[])`);
  await aq(`update country_consent_rule set updated_by = null where updated_by = any($1::uuid[])`);
  await aq(`update consent_record set guardian_account_id = null where guardian_account_id = any($1::uuid[])`);
  await aq(`delete from consent_record where subject_account_id = any($1::uuid[])`);
  await aq(`delete from app_access where account_id = any($1::uuid[])`);
  if (await has("school_agreement")) {
    await aq(`update school_agreement set signer_account_id = null where signer_account_id = any($1::uuid[])`);
    await aq(`update school_agreement set ended_by = null where ended_by = any($1::uuid[])`);
    await aq(`update school_agreement set recorded_by = null where recorded_by = any($1::uuid[])`);
    await aq(`update school_app set changed_by_account = null where changed_by_account = any($1::uuid[])`);
    await aq(`update school_email_check set created_by = null where created_by = any($1::uuid[])`);
    await aq(`delete from web_session where account_id = any($1::uuid[])`);
  }
  if (await has("account_notice")) await aq(`delete from account_notice where account_id = any($1::uuid[])`);
  if (await has("data_export")) await aq(`delete from data_export where account_id = any($1::uuid[])`);
  // Accepted terms stay 6 years (rule 25): deleting the account marks them ended (migration 027).
  await aq(`delete from account where id = any($1::uuid[])`);
  return subs;
}
