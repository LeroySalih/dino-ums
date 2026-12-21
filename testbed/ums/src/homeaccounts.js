// Parents' own accounts, and home accounts a parent sets up for a child
// (Leroy, Dec 21 2026; GDPR design rules 5, 7, 10, 11, 13 and 25;
// docs/design/18-gdpr-sign-up.md).
//
// A parent signs up in UMS with an email address Keycloak has verified
// (/signup/parent). From their own account they can then:
//   - link to a child at a school with the school's single-use code
//     (src/parents.js, /account/link-child), one code per child; and
//   - where this installation has parent home accounts on
//     (UMS_PARENT_HOME_ACCOUNTS), set up a home account for a child under 13
//     (/account/children/new). Each child gets their own 'home' group: the
//     child is one person in it (capacity home_pupil, like a pupil who signed
//     up alone), the parent another with the group's owner and billing roles
//     and a guardian link, and the parent's acceptance is recorded for that
//     child (parent_acceptance, confirmed_via 'home_account'). So each child
//     has their own guardian link, settings and agreement record.
// Anything paid for a home account is bought by the parent through Paddle
// (src/billing.js; the child's account can never start a payment).
// Home data is deleted 90 days after a paid subscription lapses, after a
// reminder email to the parent to renew or export (runHomeLapses below).
import { config } from "./config.js";
import { pool, tx } from "./db.js";
import * as keycloak from "./keycloak.js";
import { audit, ensurePerson } from "./people.js";
import { installation } from "./installation.js";
import { currentVersions, recordAcceptance } from "./legal.js";
import { RELATIONSHIPS, isPupilAccount } from "./parents.js";
import { deleteGroupsAndAccounts } from "./cleanup.js";
import { send } from "./mailer.js";
import { USERNAME, grantAppAccess, loginFree } from "./signup.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/** Home data goes this many days after a paid subscription lapses (rule 13). */
export const HOME_LAPSE_DAYS = 90;
/** And never sooner than this many days after the reminder email. */
export const HOME_REMINDER_NOTICE_DAYS = 14;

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

/** The problem with the "set up my child" form, or null. */
export function checkChildForm({ given, login, password, password2, relationship, responsibility }) {
  if (given && given.trim().length > 60) return "That first name is too long.";
  if (!USERNAME.test(login)) return "Usernames are 3 to 30 letters, numbers, - or _ (no spaces, no email).";
  if (String(password ?? "").length < 8) return "The password needs at least 8 characters.";
  if (password !== password2) return "The two passwords are different.";
  if (password.toLowerCase() === login) return "The password can't be the username.";
  if (!RELATIONSHIPS.includes(String(relationship ?? ""))) return "Choose how you are related to the child.";
  if (responsibility !== true && responsibility !== "yes") return "Tick the box to confirm you have parental responsibility for the child.";
  return null;
}

/**
 * A verified parent sets up a home account for their child. `versions` are the
 * Terms and Privacy versions the parent ticked (today's). Returns ids.
 */
export async function createHomeChild({ parent, given = null, login, password, relationship, responsibility, versions, ip = null, appCode = null, kc = kcClient }) {
  const inst = installation();
  if (!inst.parentHomeAccounts) throw fail(404, "parent_home_accounts_off", "Parents can't set up home accounts here");
  const v = await verifiedParent(pool, parent);
  if (!v.ok) throw fail(403, v.reason, v.reason === "email_not_verified"
    ? "Only a parent account with a verified email address can set up a child's account"
    : "Pupil accounts can't set up an account for a child. A parent signs in with their own account");
  const problem = checkChildForm({ given, login, password, password2: password, relationship, responsibility });
  if (problem) throw fail(400, "bad_request", problem);
  const now = currentVersions();
  if (!versions || versions.terms !== now.terms || versions.privacy !== now.privacy) throw fail(409, "accept_current_terms", "Accept the current Terms and Privacy Statement");
  if (!(await loginFree(pool, login, kc))) throw fail(409, "login_taken", "That username is already used. Pick another.");
  const childName = String(given ?? "").trim() || null;
  const kcId = await kc.createUser({ username: login, firstName: childName ?? undefined, password: { value: password } });
  try {
    return await tx(async (db) => {
      const child = (await db.query(
        `insert into account (keycloak_sub, username, display_name, country_code, home_parent_account_id) values ($1,$2,$3,$4,$5) returning *`,
        [kcId, login, childName, inst.dataRegion, parent.id])).rows[0];
      const group = (await db.query(
        `insert into "group" (kind, name, country_code, created_by_account) values ('home', 'Home', $1, $2) returning id`,
        [inst.dataRegion, parent.id])).rows[0];
      await db.query(`insert into subscription (group_id, plan_code, status, created_by, source)
                      select $1, code, 'active', $2, 'default' from plan where is_default and active limit 1`, [group.id, parent.id]);
      const childPerson = (await db.query(`insert into person (account_id, group_id, given_name) values ($1,$2,$3) returning id`,
        [child.id, group.id, childName])).rows[0];
      const [first, ...rest] = String(parent.display_name ?? "").split(" ");
      const parentPerson = await ensurePerson(db, { accountId: parent.id, groupId: group.id, given: first || null, family: rest.join(" ") || null });
      for (const role of ["owner", "billing"]) await db.query(`insert into group_role (person_id, role) values ($1,$2)`, [parentPerson.id, role]);
      const g = (await db.query(
        `insert into guardianship (guardian_person_id, pupil_person_id, relationship, status, confirmed_by, confirmed_at, confirmed_via, linked_at)
         values ($1,$2,$3,'active',$1, now(), 'home_account', now()) returning id`, [parentPerson.id, childPerson.id, relationship])).rows[0];
      const rec = (await db.query(
        `insert into parent_acceptance (account_id, guardian_person_id, pupil_person_id, group_id, guardianship_id, relationship,
                                        terms_version, privacy_version, responsibility, confirmed_via, via, ip)
         values ($1,$2,$3,$4,$5,$6,$7,$8,true,'home_account',$9,$10) returning id`,
        [parent.id, parentPerson.id, childPerson.id, group.id, g.id, relationship, versions.terms, versions.privacy, appCode ?? "ums", ip])).rows[0];
      await recordAcceptance(db, { accountId: parent.id, versions, via: appCode ?? "ums", context: "home_child", ip });
      await db.query(`insert into home_settings (group_id, updated_by) values ($1,$2)`, [group.id, parent.id]);
      if (appCode) await grantAppAccess(db, child.id, appCode, "signup");
      await audit(db, { actorAccount: parent.id, actorPerson: parentPerson.id, capacity: "guardian", via: appCode ?? "ums", groupId: group.id,
        action: "signup.home_child", targetType: "account", targetId: child.id,
        after: { guardianship: g.id, acceptance: rec.id, relationship, name_given: Boolean(childName) } });
      return { account_id: child.id, group_id: group.id, person_id: childPerson.id, guardian_person_id: parentPerson.id,
        guardianship_id: g.id, acceptance_id: rec.id, login };
    });
  } catch (e) {
    await kc.deleteUser(kcId).catch(() => {});
    throw e;
  }
}

/** The home accounts this parent set up, one per child, with plan and settings. */
export async function homeChildren(db, parentAccountId) {
  return (await db.query(
    `select g.id as group_id, ca.username, ca.id as account_id, cp.given_name, gs.relationship, gs.linked_at,
            (select s.plan_code from subscription s where s.group_id = g.id and s.status = 'active' order by (s.scope = '*') desc, s.starts_at desc limit 1) as plan_code,
            (select s.source = 'paddle' from subscription s where s.group_id = g.id and s.status = 'active' and s.source = 'paddle' limit 1) as paid,
            g.delete_after
       from "group" g join person pp on pp.group_id = g.id and pp.account_id = $1
       join guardianship gs on gs.guardian_person_id = pp.id and gs.status = 'active'
       join person cp on cp.id = gs.pupil_person_id and cp.group_id = g.id
       join account ca on ca.id = cp.account_id
      where g.kind = 'home' and g.status = 'active'
      order by gs.linked_at`, [parentAccountId])).rows;
}

// --- home settings (rule 5) -------------------------------------------------------

export const HOME_SETTINGS = [
  { key: "leaderboards", label: "Leaderboards", help: "Apps may show this account's name or scores on a leaderboard." },
  { key: "rankings", label: "Rankings", help: "Apps may show where this account ranks against others." },
  { key: "sharing", label: "Showing work to others", help: "Apps may show this account's work to other people." },
];

/**
 * Who may change a home group's settings: the parent who set the child up, or
 * the pupil who signed up alone (their own). Returns the capacity or null.
 */
export async function homeSettingsCapacity(db, accountId, groupId) {
  const r = (await db.query(
    `select g.kind, exists (select 1 from person p join group_role r on r.person_id = p.id and r.role = 'owner' where p.group_id = g.id and p.account_id = $1) as parent,
            exists (select 1 from person p join account a on a.id = p.account_id where p.group_id = g.id and p.account_id = $1 and a.self_signed_up_at is not null) as self
       from "group" g where g.id = $2`, [accountId, groupId])).rows[0];
  if (!r || r.kind !== "home") return null;
  return r.parent ? "guardian" : r.self ? "self" : null;
}

/** A home group's settings: all off unless the parent (or the pupil who signed up alone) turned them on. */
export async function homeSettings(db, groupId) {
  const r = (await db.query(`select leaderboards, rankings, sharing from home_settings where group_id = $1`, [groupId])).rows[0];
  return { leaderboards: Boolean(r?.leaderboards), rankings: Boolean(r?.rankings), sharing: Boolean(r?.sharing) };
}

export async function setHomeSettings(db, { accountId, groupId, values, via = "ums" }) {
  const capacity = await homeSettingsCapacity(db, accountId, groupId);
  if (!capacity) throw fail(403, "forbidden", "Only the parent, or the pupil who made this account, can change its settings");
  const before = await homeSettings(db, groupId);
  const after = Object.fromEntries(HOME_SETTINGS.map((s) => [s.key, values?.[s.key] === true]));
  await db.query(
    `insert into home_settings (group_id, leaderboards, rankings, sharing, updated_at, updated_by) values ($1,$2,$3,$4, now(), $5)
     on conflict (group_id) do update set leaderboards = $2, rankings = $3, sharing = $4, updated_at = now(), updated_by = $5`,
    [groupId, after.leaderboards, after.rankings, after.sharing, accountId]);
  await audit(db, { actorAccount: accountId, capacity, via, groupId, action: "home.settings", targetType: "group", targetId: groupId, before, after });
  return after;
}

// --- 90 days after a paid subscription lapses (rule 13) -------------------------------

/**
 * Home groups whose paid subscription has lapsed: no active Paddle
 * subscription, and one that ended. Reads only. For each: when it lapsed,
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
      where g.kind = 'home' and g.status = 'active'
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

/** Runs runHomeLapses with the retention sweep's timing. */
export function startHomeLapseSweep({ deleteLogin }) {
  if ((config.homeLapseJobs ?? "preview") === "off") return;
  const go = () => runHomeLapses({ deleteLogin, log: (m) => console.log(`[home-lapse] ${m}`) })
    .then((r) => { if (r.mode === "preview" && (r.reminded.length || r.deleted.length)) console.log(`[home-lapse] preview: ${r.reminded.length} reminders and ${r.deleted.length} deletions are due (UMS_HOME_LAPSE_JOBS=on to do them)`); })
    .catch((e) => console.error("[home-lapse] sweep failed:", e.message));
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
            greatest(
              (select max(m.year_group) from membership m where m.person_id = p.id and m.role = 'pupil' and m.status = 'active'),
              (select max(c.year_group) from class_member cm join class c on c.id = cm.class_id
                where cm.person_id = p.id and cm.role = 'pupil' and cm.status = 'active' and c.status = 'active')) as year
       from person p join account a on a.id = p.account_id where p.id = $1`, [personId])).rows[0];
  if (!r || r.home_child) return false;
  if (r.self) return true;
  return r.year != null && Number(r.year) >= OLDER_PUPIL_FROM_YEAR;
}
