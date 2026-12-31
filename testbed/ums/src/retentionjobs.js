// Every retention period (GDPR design rule 13, Leroy, Dec 20 2026;
// docs/design/17-retention-and-rights.md). src/retention.js already deletes a
// school's data 12 months after its agreement ends; these jobs do the rest:
//
//   activity        activity events older than 2 years
//   audit           audit log rows (and sweep records) older than 6 years
//   change_feed     the apps' archived/removed feed older than 400 days
//   class_places    class places a pupil or teacher left more than 90 days ago
//   leavers         people who left every school more than 90 days ago (whole person, as remove_person)
//   inactive        logins with no sign-in for 2 years: flagged to the school admin,
//                   then deleted 90 days later unless they sign in
//   billing         Paddle events and ended subscriptions older than 6 years
//
// Shown on the Retention page but run elsewhere: agreement records 6 years after
// they end (src/records.js, GDPR day 6) and home accounts 90 days after their plan
// lapses (src/homeaccounts.js, UMS_HOME_LAPSE_JOBS, GDPR day 7), and classes
// without a school 90 days after their last use (src/noschool.js).
//
// UMS_RETENTION_JOBS=preview (the default) only works out what is due and
// records the counts (table retention_run); nothing is deleted, flagged or
// emailed. UMS_RETENTION_JOBS=delete does it. Each person deleted writes a
// 'removed' row to the apps' feed (migration 036), so apps delete their copy.
// Records and logs keep ids and counts only, never names.
import { config } from "./config.js";
import { audit } from "./people.js";
import { planRemoval, removePerson } from "./removal.js";
import { deleteGroupsAndAccounts } from "./cleanup.js";
import { planRetention } from "./retention.js";
import { RECORD_TABLES, RECORD_YEARS } from "./records.js";
import { HOME_END_DAYS, endedHomes, planHomeLapses } from "./homeaccounts.js";
import { closedHomeAccounts } from "./closeaccount.js";
import { CLOSE_DAYS, UNUSED_DAYS, closedAccounts, unusedClasses } from "./noschool.js";
import { KEEP_DAYS, asking } from "./parentverify.js";
import { send as sendMail } from "./mailer.js";
import { why } from "./why.js";

const R = () => config.retention;
const ago = (now, unit, n) => {
  const d = new Date(now);
  if (unit === "months") d.setMonth(d.getMonth() - n);
  else if (unit === "years") d.setFullYear(d.getFullYear() - n);
  else d.setDate(d.getDate() - n);
  return d;
};
const LIVE = ["pending", "invited", "active", "suspended"];
const n = async (db, sql, params) => (await db.query(sql, params)).rows[0].n;

// People who have left every school they were at, the latest more than 90 days ago.
const LEAVERS = `
  select p.id from person p
   where exists (select 1 from membership m where m.person_id = p.id)
     and not exists (select 1 from membership m where m.person_id = p.id and m.status = any($2))
     and (select max(coalesce(m.ended_at, m.decided_at)) from membership m where m.person_id = p.id) < $1
     and not exists (select 1 from guardianship g where g.guardian_person_id = p.id and g.status = 'active')
   order by p.id`;

// Logins with no sign-in (or never, since they were made) for 2 years, not yet flagged.
const INACTIVE = `
  select a.id, coalesce(a.last_login_at, a.created_at) as last_seen from account a
   where a.status = 'active' and not a.is_platform_admin
     and coalesce(a.last_login_at, a.created_at) < $1
     and not exists (select 1 from inactive_account_flag f where f.account_id = a.id)
   order by a.id`;

// Flags whose 90 days are over, and who still haven't signed in.
const INACTIVE_DUE = `
  select f.account_id from inactive_account_flag f join account a on a.id = f.account_id
   where f.delete_after < $1 and coalesce(a.last_login_at, a.created_at) <= f.flagged_at and not a.is_platform_admin
   order by f.account_id`;

/** Counts of what each job would delete now. Reads only. */
export async function planJobs(db, now = new Date()) {
  const r = R();
  const cut = {
    activity: ago(now, "months", r.activityMonths), audit: ago(now, "years", r.auditYears), feed: ago(now, "days", r.changeFeedDays),
    leavers: ago(now, "days", r.leaverDays), inactive: ago(now, "months", r.inactiveMonths), billing: ago(now, "years", r.billingYears),
  };
  const leavers = (await db.query(LEAVERS, [cut.leavers, LIVE])).rows.map((x) => x.id);
  const toFlag = (await db.query(INACTIVE, [cut.inactive])).rows;
  const inactiveDue = (await db.query(INACTIVE_DUE, [now])).rows.map((x) => x.account_id);
  const schools = await planRetention(db, now);
  return {
    now: now.toISOString(),
    mode: r.jobs,
    jobs: [
      { key: "school_data", label: "Schools 12 months after their agreement ended", rule: `${r.readOnlyMonths} months read-only, then deleted`,
        due: schools.length, note: config.retention.autoDelete ? "Runs by itself (src/retention.js)." : "Automatic deletion is off (UMS_RETENTION_AUTO_DELETE)." },
      { key: "activity", label: "Activity events", rule: `${r.activityMonths} months`,
        due: await n(db, `select count(*)::int n from activity_event where occurred_at < $1`, [cut.activity]) },
      { key: "audit", label: "Audit log", rule: `${r.auditYears} years (ids and counts only)`,
        due: await n(db, `select count(*)::int n from audit_log where occurred_at < $1`, [cut.audit]) },
      { key: "change_feed", label: "Apps' archived and removed feed", rule: `${r.changeFeedDays} days`,
        due: await n(db, `select count(*)::int n from account_change where occurred_at < $1`, [cut.feed]) },
      { key: "class_places", label: "Class places left", rule: `${r.leaverDays} days after leaving the class`,
        due: await n(db, `select count(*)::int n from class_member where status = 'left' and left_at < $1`, [cut.leavers]) },
      { key: "leavers", label: "Pupils and staff who left their school", rule: `${r.leaverDays} days after leaving`,
        due: leavers.length },
      { key: "inactive_flag", label: "Logins with no sign-in: flag to the school admin", rule: `${r.inactiveMonths} months without signing in`,
        due: toFlag.length },
      { key: "inactive_delete", label: "Flagged logins still unused: delete", rule: `${r.inactiveGraceDays} days after the flag`,
        due: inactiveDue.length },
      { key: "billing", label: "Billing records", rule: `${r.billingYears} years`,
        due: await n(db, `select (select count(*) from paddle_event where received_at < $1)
                              + (select count(*) from subscription where status in ('cancelled','expired') and ends_at < $1)::int as n`, [cut.billing]) },
      { key: "agreements", label: "School agreements and accepted terms", rule: `${RECORD_YEARS} years after they end`,
        due: await n(db, `select (${RECORD_TABLES.map((t) => `(select count(*) from ${t} where ended_at < now() - make_interval(years => $1))`).join(" + ")})::int as n`, [RECORD_YEARS]),
        note: "Deleted by the school sweep (src/records.js)." },
      { key: "home_data", label: "Home accounts after their plan lapses", rule: "90 days, after a reminder",
        due: (await planHomeLapses(db, now)).filter((h) => h.due !== "wait").length,
        note: `Run by the home accounts sweep (UMS_HOME_LAPSE_JOBS=${config.homeLapseJobs ?? "preview"}).` },
      { key: "home_closed", label: "Closed home accounts, and accounts suspended for being under 13", rule: `${HOME_END_DAYS} days after closing or suspending`,
        due: (await closedHomeAccounts(db, now)).length, note: "Always on (src/closeaccount.js)." },
      { key: "home_ended", label: "Children's home accounts after a parent ended permission", rule: `${HOME_END_DAYS} days after permission ended`,
        due: (await endedHomes(db, now)).length, note: "Always on (src/homeaccounts.js)." },
      { key: "parent_emails", label: "Parents' email addresses nobody confirmed", rule: `${KEEP_DAYS} days after they were typed or last written to`,
        due: !asking.on ? 0 : await n(db, `select count(*)::int n from parent_contact c where verified_at is null and greatest(entered_at, (select max(m.sent_at) from parent_contact_mail m where m.contact_id = c.id)) < $1`, [ago(now, "days", KEEP_DAYS)]),
        // Nobody can confirm an address while the emails that ask are off, so none is deleted for it.
        note: asking.on ? "Always on (src/parentverify.js)." : "Off: these addresses are kept until the emails that ask parents to confirm are switched on (src/parentverify.js)." },
      { key: "no_school_classes", label: "Classes without a school, with their pupils", rule: `${UNUSED_DAYS} days after the class was last used`,
        due: await unusedClasses(db, now), note: "Always on (src/noschool.js)." },
      { key: "no_school_teachers", label: "Closed accounts of teachers without a school", rule: `${CLOSE_DAYS} days after the teacher closed it`,
        due: (await closedAccounts(db, now)).length, note: "Always on (src/noschool.js)." },
    ],
    _cut: cut, _leavers: leavers, _toFlag: toFlag, _inactiveDue: inactiveDue,
  };
}

/** The plan without its internal lists: safe to show or log (counts only). */
export const publicPlan = ({ _cut, _leavers, _toFlag, _inactiveDue, ...p }) => p;

/**
 * Runs the jobs. mode "preview" records the plan and changes nothing else.
 * tx runs a function in one transaction; each person is removed in their own.
 * deleteLogin(keycloakSub) deletes a Keycloak user; mail({ to, subject, text }) sends email.
 */
export async function runJobs({ tx, now = new Date(), mode = R().jobs, deleteLogin, mail = sendMail, log = () => {} }) {
  const plan = await tx((db) => planJobs(db, now));
  const results = Object.fromEntries(plan.jobs.map((j) => [j.key, { due: j.due }]));
  if (mode !== "delete") {
    await tx((db) => db.query(`insert into retention_run (mode, results) values ('preview', $1)`, [JSON.stringify(results)]));
    return { mode: "preview", plan: publicPlan(plan), results };
  }
  const c = plan._cut;
  const del = async (key, sql, params) => {
    const k = await tx(async (db) => (await db.query(sql, params)).rowCount);
    results[key].deleted = (results[key].deleted ?? 0) + k;
    if (k) log(`${key}: deleted ${k}`);
  };

  await del("activity", `delete from activity_event where occurred_at < $1`, [c.activity]);
  await del("audit", `delete from audit_log where occurred_at < $1`, [c.audit]);
  await del("audit", `delete from retention_run where ran_at < $1`, [c.audit]);
  await del("change_feed", `delete from account_change where occurred_at < $1`, [c.feed]);
  await del("class_places", `delete from class_member where status = 'left' and left_at < $1`, [c.leavers]);

  // Whole people: one transaction each, so one that can't go doesn't stop the rest.
  const removeAll = async (key, personIds, reason) => {
    const out = results[key];
    out.deleted ??= 0; out.blocked ??= 0;
    for (const id of personIds) {
      const blocked = await tx(async (db) => {
        const p = await planRemoval(db, id);
        if (!p.can_remove) return p.blockers;
        await removePerson(db, id, { deleteLogin, pupilLogins: true, reason });
        return null;
      }).catch((e) => [why(e)]);
      if (blocked) { out.blocked++; (out.blockers ??= []).push({ person_id: id, blockers: blocked }); }
      else out.deleted++;
    }
    if (out.deleted) log(`${key}: deleted ${out.deleted} people`);
  };
  await removeAll("leavers", plan._leavers, "left_school_90_days");

  // Inactive logins: unflag anyone who signed in, flag new ones, delete flagged ones past their date.
  await tx((db) => db.query(`delete from inactive_account_flag f using account a
                              where a.id = f.account_id and coalesce(a.last_login_at, a.created_at) > f.flagged_at`));
  if (plan._toFlag.length) {
    const deleteAfter = new Date(now.getTime() + R().inactiveGraceDays * 86400_000);
    const told = await tx(async (db) => {
      for (const a of plan._toFlag) {
        await db.query(`insert into inactive_account_flag (account_id, flagged_at, last_seen_at, delete_after) values ($1,$2,$3,$4)
                        on conflict do nothing`, [a.id, now, a.last_seen, deleteAfter]);
      }
      return tellSchoolAdmins(db, plan._toFlag.map((a) => a.id), deleteAfter, mail);
    });
    results.inactive_flag.flagged = plan._toFlag.length;
    results.inactive_flag.schools_told = told;
    log(`inactive: flagged ${plan._toFlag.length} logins, told ${told} school(s)`);
  }
  if (plan._inactiveDue.length) {
    const out = results.inactive_delete;
    out.deleted = 0; out.blocked = 0;
    for (const accountId of plan._inactiveDue) {
      const people = await tx(async (db) => (await db.query(`select id from person where account_id = $1 order by id`, [accountId])).rows.map((r) => r.id));
      if (!people.length) {
        const subs = await tx(async (db) => deleteGroupsAndAccounts(db, [], [accountId]));
        for (const s of subs) await deleteLogin?.(s).catch(() => {});
        out.deleted++;
        continue;
      }
      await removeAll("inactive_delete", people, "inactive_2_years");   // the login goes with its last person
    }
  }

  await del("billing", `delete from paddle_event where received_at < $1`, [c.billing]);
  await del("billing", `delete from trial_claim where claimed_at < $1`, [c.billing]);
  await del("billing", `with gone as (select id from subscription where status in ('cancelled','expired') and ends_at < $1
                                       and not exists (select 1 from trial_claim t where t.subscription_id = subscription.id))
                        delete from subscription s using gone where s.id = gone.id`, [c.billing]);

  await tx(async (db) => {
    await db.query(`insert into retention_run (mode, results) values ('delete', $1)`, [JSON.stringify(results)]);
    await audit(db, { capacity: "system", via: "retention", action: "retention.jobs", after: countsOnly(results) });
  });
  return { mode: "delete", plan: publicPlan(plan), results };
}

const countsOnly = (results) => Object.fromEntries(Object.entries(results).map(([k, v]) => [k, Object.fromEntries(
  Object.entries(v).filter(([, x]) => typeof x === "number"))]));

/**
 * Emails each school admin once, for the logins at their school just flagged.
 * The email has a count, a date and a link: no names, logins or ids.
 * Returns how many schools were told.
 */
async function tellSchoolAdmins(db, accountIds, deleteAfter, mail) {
  const bySchool = (await db.query(
    `select m.school_id, s.name, count(distinct p.account_id)::int as n
       from person p join membership m on m.person_id = p.id and m.status = any($2) join school s on s.id = m.school_id
      where p.account_id = any($1::uuid[]) and not s.is_personal
      group by m.school_id, s.name`, [accountIds, LIVE])).rows;
  let told = 0;
  const date = deleteAfter.toISOString().slice(0, 10);
  for (const s of bySchool) {
    const admins = (await db.query(
      `select distinct a.email from membership m join person p on p.id = m.person_id join account a on a.id = p.account_id
        where m.school_id = $1 and m.role = 'school_admin' and m.status = 'active' and a.status = 'active' and a.email is not null`,
      [s.school_id])).rows.map((r) => r.email);
    let sent = false;
    for (const to of admins) {
      sent = (await mail({ to, subject: `${s.n} account${s.n === 1 ? "" : "s"} at ${s.name} will be deleted unless used`,
        text: `${s.n} account${s.n === 1 ? " has" : "s have"} not signed in to any mr-salih.org app for ${R().inactiveMonths / 12} years.\n\n`
          + `Under our data rules, ${s.n === 1 ? "it" : "they"} will be deleted on ${date} unless ${s.n === 1 ? "it signs" : "they sign"} in before then. `
          + `Nothing else changes until that day.\n\nSee who it is on your school's Users page: ${config.publicUrl}/school/${s.school_id}\n\n`
          + `If someone has left, you can end their place there now. If they still need the account, ask them to sign in.\n` }).catch(() => false)) || sent;
    }
    await db.query(`update inactive_account_flag set notified = notified || to_jsonb($2::text)
                     where account_id in (select p.account_id from person p join membership m on m.person_id = p.id where m.school_id = $3::uuid)
                       and account_id = any($1::uuid[])`, [accountIds, s.school_id, s.school_id]);
    if (sent) told++;
  }
  // Home accounts (no school): the parent who set it up is told (rule 13).
  const homes = (await db.query(
    `select g.id, count(distinct p.account_id)::int as n,
            array(select distinct a.email::text from person op join group_role r on r.person_id = op.id and r.role in ('owner','billing')
                    join account a on a.id = op.account_id where op.group_id = g.id and a.email is not null and a.status = 'active') as parents,
            array(select a.email::text from person op join account a on a.id = op.account_id
                   where op.group_id = g.id and a.id = any($1::uuid[]) and a.self_signed_up_at is not null and a.email is not null and a.status = 'active') as pupils
       from person p join "group" g on g.id = p.group_id and g.kind = 'home'
      where p.account_id = any($1::uuid[]) group by g.id`, [accountIds])).rows;
  for (const h of homes) {
    let sent = false;
    for (const to of h.parents) {
      sent = (await mail({ to, subject: "A home account on mr-salih.org will be deleted unless used",
        text: `${h.n === 1 ? "An account" : `${h.n} accounts`} in a home account you set up on mr-salih.org ${h.n === 1 ? "has" : "have"} not signed in for ${R().inactiveMonths / 12} years.\n\n`
          + `Under our data rules, ${h.n === 1 ? "it" : "they"} will be deleted on ${date} unless ${h.n === 1 ? "it signs" : "they sign"} in before then. `
          + `You can download the work first.\n\nSign in to see it: ${config.publicUrl}/account\n\nThis is a service email about your account.\n` }).catch(() => false)) || sent;
    }
    // A pupil who signed up alone is told themselves (rules 10 and 13), in simple words (rule 1).
    for (const to of h.pupils) {
      sent = (await mail({ to, subject: "Your mr-salih.org account will be deleted unless you use it",
        text: `You have not used your mr-salih.org account for ${R().inactiveMonths / 12} years.\n\n`
          + `If you want to keep it, sign in before ${date}. If you don't sign in, we will delete the account and everything in it on that day.\n\n`
          + `Sign in here: ${config.publicUrl}/account\n\nWe sent this email because it is about your account.\n` }).catch(() => false)) || sent;
    }
    if (sent) told++;
  }
  // A teacher with classes and no school (src/noschool.js) is told themselves. Their pupils have no email.
  const teachers = (await db.query(
    `select distinct a.email::text as email from person p join "group" g on g.id = p.group_id and g.kind = 'no_school'
       join membership m on m.person_id = p.id and m.role = 'teacher' join account a on a.id = p.account_id
      where a.id = any($1::uuid[]) and a.email is not null and a.status = 'active'`, [accountIds])).rows;
  for (const { email } of teachers) {
    if (await mail({ to: email, subject: "Your mr-salih.org account will be deleted unless you use it",
      text: `You have not signed in to your mr-salih.org account for ${R().inactiveMonths / 12} years.\n\n`
        + `Under our data rules, we will delete the account and any classes you made on ${date}, unless you sign in before then.\n\n`
        + `Sign in here: ${config.publicUrl}/account/classes\n\nThis is a service email about your account.\n` }).catch(() => false)) told++;
  }
  return told;
}

/** Runs the jobs with the retention sweep: now (after 60s) and every UMS_RETENTION_SWEEP_HOURS. */
export function startRetentionJobs({ tx, deleteLogin }) {
  console.log(`[retention] jobs mode: ${R().jobs}${R().jobs === "preview" ? " (nothing is deleted; UMS_RETENTION_JOBS=delete turns it on)" : ""}`);
  const run = () => runJobs({ tx, deleteLogin, log: (m) => console.log(`[retention] ${m}`) })
    .then((r) => { if (r.mode === "preview") console.log(`[retention] preview: ${r.plan.jobs.filter((j) => j.due).map((j) => `${j.key} ${j.due}`).join(", ") || "nothing due"}`); })
    .catch((e) => console.error("[retention] jobs failed:", why(e)));
  setTimeout(run, 60_000).unref();
  setInterval(run, R().sweepHours * 3600_000).unref();
}
