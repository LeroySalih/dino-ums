// Removing one person from UMS, for mistakes and duplicates (a test sign-up, a
// pupil entered twice). Used by the admin API (src/admin.js):
//   GET  /v1/admin/people/:id/removal   preview, changes nothing
//   POST /v1/admin/people/:id/remove    { confirm: true } does it
//
// What goes: the person, their memberships, class places, group roles,
// guardian links, invitations for them and their activity events. Their
// group goes too, but only a solo teacher's or personal group that nobody
// else is in, or a teacher's own classes without a school (with their pupils). Their login (account + Keycloak user) goes only when that
// account has no other person; otherwise it is left exactly as it is, so a
// login shared with another group (e.g. Leroy's main person) keeps working.
//
// This is not the retention path for people who leave (Q5: 90 days' grace,
// then delete); for them, end the membership. The audit log is kept and
// records ids and counts only.
//
// It refuses, with reasons ("blockers"), when removal could lose something
// that matters: billing history or licences on the group, a group left with
// people but no owner, a platform admin's login, or the caller's own login.

import { deleteTeachersClasses } from "./noschool.js";

const fail = (status, code, message, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });
const count = async (db, sql, params) => (await db.query(sql, params)).rows[0].n;

/** Works out what removing this person would do. Locks the rows it reads. */
export async function planRemoval(db, personId, { adminAccountId } = {}) {
  const p = (await db.query(
    `select p.id, p.account_id, p.group_id, p.status, short_name(p.given_name, p.family_name) as name,
            g.kind as group_kind, acc.keycloak_sub, acc.is_platform_admin,
            case when acc.username is not null then 'pin' else 'email' end as sign_in
       from person p join "group" g on g.id = p.group_id join account acc on acc.id = p.account_id
      where p.id = $1 for update of p`, [personId])).rows[0];
  if (!p) throw fail(404, "not_found", "No such person");

  const blockers = [];
  const otherPeopleInAccount = await count(db, `select count(*)::int n from person where account_id = $1 and id <> $2`, [p.account_id, p.id]);
  const otherPeopleInGroup = await count(db, `select count(*)::int n from person where group_id = $1 and id <> $2`, [p.group_id, p.id]);
  const groupRoles = (await db.query(`select role from group_role where person_id = $1 order by role`, [p.id])).rows.map((r) => r.role);

  // A teacher without a school (src/noschool.js) takes their classes and pupils with them.
  const ownClasses = p.group_kind === "no_school" && (await count(db, `select count(*)::int n from membership where person_id = $1 and role = 'teacher'`, [p.id])) > 0;
  const deleteGroup = ownClasses || (["solo_teacher", "personal"].includes(p.group_kind) && otherPeopleInGroup === 0);
  const deleteAccount = otherPeopleInAccount === 0;

  if (adminAccountId && p.account_id === adminAccountId) {
    blockers.push("This is your own login. Remove it another way, not through the admin connector.");
  }
  if (await count(db, `select count(*)::int n from "group" where id = $1 and home_paused_at is not null`, [p.group_id])) {
    blockers.push("This home account is paused. Nothing is deleted until it is restarted.");
  }
  if (deleteAccount && p.is_platform_admin) blockers.push("This login is a platform admin.");
  if (!deleteGroup && groupRoles.includes("owner")) {
    const owners = await count(db, `select count(*)::int n from group_role gr where gr.role = 'owner' and gr.person_id in
                                      (select id from person where group_id = $1 and id <> $2 and status = 'active')`, [p.group_id, p.id]);
    if (owners === 0) blockers.push("They are the only owner of a group that still has other people. Make someone else owner first.");
  }

  let group = { id: p.group_id, kind: p.group_kind, action: deleteGroup ? "delete" : "keep", other_people: otherPeopleInGroup };
  if (deleteGroup) {
    const g = (await db.query(
      `select (select count(*) from school where group_id = $1)::int as schools,
              (select count(*) from school where group_id = $1 and not is_personal)::int as real_schools,
              (select count(*) from class where group_id = $1)::int as classes,
              (select count(*) from subscription where group_id = $1 and source <> 'default')::int as billing_subscriptions,
              (select count(*) from subscription s join plan pl on pl.code = s.plan_code where s.group_id = $1 and pl.tier = 'paid')::int as paid_subscriptions,
              (select count(*) from trial_claim where group_id = $1)::int as trial_claims,
              (select count(*) from licence_pause where teacher_group_id = $1 or covering_group_id = $1)::int as licence_pauses,
              (select count(*) from paddle_event where group_id = $1)::int as paddle_events`, [p.group_id])).rows[0];
    if (g.billing_subscriptions || g.paid_subscriptions || g.trial_claims || g.paddle_events) {
      blockers.push("Their group has billing history (a paid plan, a trial or Paddle events). It is not removed here.");
    }
    if (g.licence_pauses) blockers.push("Their group is part of a paused licence.");
    if (g.real_schools) blockers.push("Their group holds a real school, not just a personal one.");
    group = { ...group, schools: g.schools, classes: g.classes };
  }
  if (deleteAccount) {
    const lp = await count(db, `select count(*)::int n from licence_pause where account_id = $1`, [p.account_id]);
    if (lp) blockers.push("Their login has a paused licence.");
  }

  const counts = (await db.query(
    `select (select count(*) from membership where person_id = $1)::int as memberships,
            (select count(*) from class_member where person_id = $1)::int as class_places,
            (select count(*) from guardianship where $1 in (guardian_person_id, pupil_person_id))::int as guardian_links,
            (select count(*) from invitation where pupil_person_id = $1)::int as invitations,
            (select count(*) from activity_event where person_id = $1)::int as activity_events`, [p.id])).rows[0];

  return {
    person: { person_id: p.id, name: p.name, group_id: p.group_id, status: p.status },
    removes: { ...counts, group_roles: groupRoles },
    group,
    account: {
      id: p.account_id,
      action: deleteAccount ? "delete" : "keep",
      other_people: otherPeopleInAccount,
      sign_in: p.sign_in,
      login: deleteAccount ? "deleted from UMS and Keycloak" : "left as it is (it is used by other people records)",
    },
    blockers,
    can_remove: blockers.length === 0,
    // Kept inside UMS only (admin.js never returns these).
    _keycloakSub: p.keycloak_sub,
  };
}

/**
 * Removes the person as planned. deleteLogin(keycloakSub) is called last, inside
 * the transaction, so a Keycloak failure undoes the database changes too.
 *
 * A teacher without a school takes their pupils with them, and deleteLogin is
 * called for each pupil too. pupilLogins: true says that the caller's deleteLogin
 * really deletes them. Without it this refuses, so no login is ever left behind.
 */
export async function removePerson(db, personId, { adminAccountId, deleteLogin, pupilLogins = false, reason = "removed_by_admin" }) {
  const plan = await planRemoval(db, personId, { adminAccountId });
  if (!plan.can_remove) throw fail(409, "cannot_remove", `Not removed: ${plan.blockers.join(" ")}`, { plan });
  const pid = plan.person.person_id;
  const gid = plan.group.id;
  const aid = plan.account.id;
  const q = (sql, params) => db.query(sql, params);
  const pupilSubs = plan.group.kind === "no_school" && plan.group.action === "delete" ? await deleteTeachersClasses(db, pid) : [];
  if (pupilSubs.length && !pupilLogins) throw fail(409, "pupil_logins", "This teacher still has classes, and the pupils' logins must go with them.");
  if (plan.group.kind === "no_school") await q(`delete from product_email_choice where account_id = $1`, [aid]);
  // Why, for the apps' feed of removed people (migration 036's trigger reads it).
  await q(`select set_config('ums.removal_reason', $1, true)`, [reason]);

  // Links to this person from rows that stay.
  await q(`update membership set decided_by = null where decided_by = $1`, [pid]);
  await q(`update class_member set added_by = null where added_by = $1`, [pid]);
  await q(`update guardianship set confirmed_by = null where confirmed_by = $1`, [pid]);
  await q(`update class set created_by = null where created_by = $1`, [pid]);
  await q(`update invitation set invited_by = null where invited_by = $1`, [pid]);
  await q(`update invitation set accepted_person_id = null where accepted_person_id = $1`, [pid]);
  await q(`update person set previous_person_id = null where previous_person_id = $1`, [pid]);
  await q(`update account_notice set actor_person_id = null where actor_person_id = $1`, [pid]);
  await q(`delete from account_notice where person_id = $1`, [pid]);
  await q(`delete from data_export where person_id = $1`, [pid]);

  // The person's own rows.
  await q(`delete from class_member where person_id = $1`, [pid]);
  await q(`delete from membership where person_id = $1`, [pid]);
  await q(`delete from guardianship where $1 in (guardian_person_id, pupil_person_id)`, [pid]);
  await q(`delete from invitation where pupil_person_id = $1`, [pid]);
  await q(`delete from group_role where person_id = $1`, [pid]);
  await q(`delete from activity_event where person_id = $1`, [pid]);
  await q(`delete from person where id = $1`, [pid]);

  if (plan.group.action === "delete") {
    await q(`delete from class_member where class_id in (select id from class where group_id = $1)`, [gid]);
    await q(`delete from invitation where group_id = $1`, [gid]);
    await q(`delete from class where group_id = $1`, [gid]);
    await q(`delete from membership where school_id in (select id from school where group_id = $1)`, [gid]);
    await q(`delete from school_sign_in_method where school_id in (select id from school where group_id = $1)`, [gid]);
    await q(`delete from school_app where school_id in (select id from school where group_id = $1)`, [gid]);
    await q(`delete from school_email_check where school_id in (select id from school where group_id = $1)`, [gid]);
    // Its agreement records stay (rule 25): deleting the group ends them (migration 032).
    await q(`delete from data_export where group_id = $1`, [gid]);
    await q(`delete from school where group_id = $1`, [gid]);
    await q(`delete from subscription where group_id = $1`, [gid]);   // only the default free plan gets here
    await q(`delete from activity_event where group_id = $1`, [gid]);
    await q(`delete from "group" where id = $1`, [gid]);
  }

  if (plan.account.action === "delete") {
    await q(`update "group" set created_by_account = null where created_by_account = $1`, [aid]);
    await q(`update school set verified_by = null where verified_by = $1`, [aid]);
    await q(`update subscription set created_by = null where created_by = $1`, [aid]);
    await q(`update country_consent_rule set updated_by = null where updated_by = $1`, [aid]);
    await q(`update consent_record set guardian_account_id = null where guardian_account_id = $1`, [aid]);
    await q(`delete from consent_record where subject_account_id = $1`, [aid]);
    await q(`delete from app_access where account_id = $1`, [aid]);
    await q(`update school_app set changed_by_account = null where changed_by_account = $1`, [aid]);
    await q(`update school_email_check set created_by = null where created_by = $1`, [aid]);
    await q(`delete from data_export where account_id = $1`, [aid]);
    await q(`delete from account where id = $1`, [aid]);
    await deleteLogin(plan._keycloakSub);
  }
  for (const sub of pupilSubs) await deleteLogin(sub);

  const { _keycloakSub, ...shown } = plan;
  return { ...shown, removed: true };
}
