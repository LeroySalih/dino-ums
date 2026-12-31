// Exports of what UMS holds (Leroy, Dec 5 2026; docs/design/10-school-agreements.md).
//
// - A school admin exports everything about the school, at any time, also while
//   it is read-only; in a group of schools, only their own school's part. A teacher exports only their own classes.
// - Both are bulk exports (GDPR day 4, design rule 14; Leroy, Dec 20 2026):
//   UMS emails a single-use link, valid for at most a day, to the person's
//   school address. Opening it needs a fresh sign-in as the same account with
//   an authenticator app code (Keycloak client ums-export; src/web.js), and
//   gives a download; the email never carries a file. The file is made when
//   it is downloaded and never kept, and the link's row is deleted once it
//   has expired (sweepExports).
// - Every bulk export download is emailed to the school's admins, and every
//   request and download is a flagged audit row (src/alerts.js): unusual
//   volume (a second from one school in a day) or an account under 7 days old is a high-risk alert.
// - Anyone exports their own data, also after the school's agreement ended
//   (until the data is deleted).
//
// UMS holds rosters and activity summaries. The work kept in an app is asked for
// when a bulk export's link is used, from every app with an export address
// (src/appexports.js). Work in other apps is exported from that app.
import { exportDetails, ownDetails } from "./access.js";
import { exportContacts } from "./parentcontacts.js";
import { appsForExport, classesWithPupils, schoolClasses } from "./appexports.js";
import { createHash, randomBytes } from "node:crypto";
import { config } from "./config.js";
import { audit } from "./people.js";
import { onDomain, publicAgreement } from "./agreements.js";
import { send } from "./mailer.js";
import { productEmails } from "./noschool.js";
import { why } from "./why.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const hash = (t) => createHash("sha256").update(t).digest("hex");
const APP_WORK = "UMS keeps rosters and activity summaries only. Work kept in each app (for example DINO lessons, files and marks) is exported from that app.";
export const LINK_HOURS = 24;

/** The file's note: which apps' work is in it, which should be but isn't, and where the rest is. */
function workNote(parts) {
  const names = (ok) => parts.filter((p) => p.ok === ok).map((p) => p.name).join(", ");
  const got = names(true), missing = names(false);
  return "UMS keeps rosters and activity summaries only."
    + (got ? ` Work kept in ${got} is under "apps".` : "")
    + (missing ? ` NOT COMPLETE: ${missing} didn't answer, so the work kept there is not in this file.` : "")
    + " Work kept in any other app is exported from that app.";
}

const rows = async (db, sql, params) => (await db.query(sql, params)).rows;

/**
 * The school to keep an export to, or null when the group has only this one. In a group
 * of schools (a trust) an admin of one school never gets another school's people. An
 * archived school counts: its data is still here.
 */
async function onlySchool(db, groupId, schoolId) {
  const n = (await db.query(`select count(*)::int as n from school where group_id = $1 and not is_personal`, [groupId])).rows[0].n;
  return n > 1 ? schoolId : null;
}

/** SQL: this person (column `id`) is a pupil elsewhere now and not at school $2 any more. */
const movedOn = (id) => `(not exists (select 1 from membership h where h.person_id = ${id} and h.school_id = $2 and h.role = 'pupil' and h.status not in ('left','rejected'))
  and exists (select 1 from membership e where e.person_id = ${id} and e.school_id <> $2 and e.role = 'pupil' and e.status = 'active'))`;

/** Everything UMS holds about a school group, or about one school of it (schoolId). */
export async function schoolExport(db, groupId, schoolId = null) {
  const group = (await db.query(`select id, kind, name, country_code, status, created_at from "group" where id = $1`, [groupId])).rows[0];
  if (!group) throw fail(404, "not_found", "No such group");
  const p = [groupId, schoolId];
  // $2 is null for the whole group. At one school: everyone with a place there, now or before, and its pupils' parents.
  const links = `select g.* from guardianship g join person c on c.id = g.pupil_person_id where c.group_id = $1 and ($2::uuid is null
    or (exists (select 1 from membership m where m.person_id = c.id and m.school_id = $2 and m.role = 'pupil') and not ${movedOn("c.id")}))`;
  const placed = `select p.id from person p where p.group_id = $1 and ($2::uuid is null or exists (select 1 from membership m where m.person_id = p.id and m.school_id = $2))`;
  const people = `${placed} union select guardian_person_id from (${links}) l`;
  return {
    exported_at: new Date().toISOString(), kind: "school", note: APP_WORK, ...(schoolId ? { only_school: schoolId } : {}), group,
    schools: await rows(db, `select id, name, short_code, website, email_domain, country_code, city, verification, status,
      pupil_leaderboards, pupil_rankings, pupil_sharing, parent_access, parent_averages, parent_scores, parent_practice, parent_topics, parent_working_out, parent_written_answers, anonymised_use, identifiable_use,
      breach_contact_person_id, breach_contact_email, breach_alert_method, breach_contact_phone from school
      where group_id = $1 and not is_personal and ($2::uuid is null or id = $2) order by name`, p),
    apps: await rows(db, `select sa.school_id, sa.app_code, a.name, a.purpose, a.data_used, sa.enabled, sa.changed_at
                            from school_app sa join app a on a.code = sa.app_code join school s on s.id = sa.school_id
                           where s.group_id = $1 and ($2::uuid is null or s.id = $2)`, p),
    // One agreement covers the group; who signed it is named only if they belong to this school.
    data_agreements: (await rows(db, `select a.*, ($2::uuid is null or a.signer_person_id in (${people})) as named from school_agreement a where a.group_id = $1 order by a.signed_at`, p))
      .map((a) => ({ ...publicAgreement(a), signer_name: a.named ? a.signer_name : null, signer_person_id: a.named ? a.signer_person_id : null })),
    subscriptions: await rows(db, `select scope, plan_code, status, starts_at, ends_at, is_trial from subscription where group_id = $1 order by starts_at`, [groupId]),
    people: await rows(db, `select p.id, p.given_name, p.family_name, p.external_ref, p.status, p.created_at, a.email, a.username
                              from person p join account a on a.id = p.account_id where p.id in (${people}) order by p.family_name, p.given_name`, p),
    memberships: await rows(db, `select person_id, school_id, role, status, year_group, pupil_code, started_at, ended_at from membership
                                  where person_id in (${people}) and ($2::uuid is null or school_id = $2)`, p),
    additional_fields: await rows(db, `select f.school_id, f.key, f.label, f.kind, f.subject, f.secure, f.purpose,
        coalesce((select json_agg(json_build_object('role', r.role, 'write', r.can_write) order by r.role) from pupil_field_role r where r.field_key = f.key), '[]') as roles
      from pupil_field f join school s on s.id = f.school_id where s.group_id = $1 and ($2::uuid is null or s.id = $2) order by f.label`, p),
    year_leaders: await rows(db, `select y.school_id, y.person_id, y.year_group from staff_year y join school s on s.id = y.school_id
                                   where s.group_id = $1 and ($2::uuid is null or s.id = $2) order by y.year_group`, p),
    pupil_details: await exportDetails(db, groupId, schoolId && `p.id in (${placed}) and (f.school_id = $2 or (f.school_id is null and not ${movedOn("p.id")}))`, schoolId),
    parent_emails: await exportContacts(db, `pc.pupil_person_id in (${placed}) and ($2::uuid is null or not ${movedOn("pc.pupil_person_id")})`, p),
    group_roles: await rows(db, `select person_id, role from group_role where person_id in (${placed})`, p),
    classes: await rows(db, `select id, school_id, name, code, subject, year_group, academic_year, status from class where group_id = $1 and ($2::uuid is null or school_id = $2) order by code, name`, p),
    class_members: await rows(db, `select cm.class_id, cm.person_id, cm.role, cm.status, cm.joined_at, cm.left_at
                                     from class_member cm join class c on c.id = cm.class_id where c.group_id = $1 and ($2::uuid is null or c.school_id = $2)`, p),
    guardianships: await rows(db, `select guardian_person_id, pupil_person_id, relationship, status, confirmed_at from (${links}) l`, p),
    // An event with neither a school nor a class (a sign-in) counts only for people who were never at another school.
    activity: await rows(db, `select v.app_code, v.person_id, v.school_id, v.class_id, v.event_type, v.occurred_at, v.object_type, v.object_ref, v.object_title, v.score, v.max_score, v.duration_seconds
        from activity_event v left join class c on c.id = v.class_id
       where v.group_id = $1 and ($2::uuid is null or coalesce(v.school_id, c.school_id) = $2
         or (v.school_id is null and v.class_id is null and v.person_id in (${placed})
             and not exists (select 1 from membership m where m.person_id = v.person_id and m.school_id <> $2)))
       order by v.occurred_at`, p),
  };
}

/** A teacher's own classes: the classes, their members and the activity in them. */
export async function classesExport(db, classIds) {
  return {
    exported_at: new Date().toISOString(), kind: "classes", note: APP_WORK,
    classes: await rows(db, `select c.id, c.name, c.code, c.subject, c.year_group, c.academic_year, s.name as school from class c join school s on s.id = c.school_id
                              where c.id = any($1::uuid[]) order by c.code, c.name`, [classIds]),
    members: await rows(db, `select cm.class_id, p.id as person_id, p.given_name, p.family_name, cm.role, cm.status, a.username, a.email
                               from class_member cm join person p on p.id = cm.person_id join account a on a.id = p.account_id
                              where cm.class_id = any($1::uuid[]) order by cm.class_id, cm.role desc, p.family_name`, [classIds]),
    activity: await rows(db, `select app_code, class_id, person_id, event_type, occurred_at, object_type, object_ref, object_title, score, max_score, duration_seconds
                                from activity_event where class_id = any($1::uuid[]) order by occurred_at`, [classIds]),
  };
}

/** One account's own data, across every group it is in. */
export async function selfExport(db, accountId) {
  const account = (await db.query(`select id, email, username, display_name, locale, status, created_at, last_login_at from account where id = $1`, [accountId])).rows[0];
  if (!account) throw fail(404, "not_found", "No such account");
  const mine = `select id from person where account_id = $1`;
  return {
    exported_at: new Date().toISOString(), kind: "self", note: APP_WORK, account,
    people: await rows(db, `select p.id, p.given_name, p.family_name, p.status, g.name as group_name from person p join "group" g on g.id = p.group_id where p.account_id = $1`, [accountId]),
    memberships: await rows(db, `select m.person_id, s.name as school, m.role, m.status, m.year_group, m.started_at, m.ended_at
                                   from membership m join school s on s.id = m.school_id where m.person_id in (${mine})`, [accountId]),
    classes: await rows(db, `select cm.person_id, c.name, c.code, c.subject, cm.role, cm.status, cm.joined_at from class_member cm join class c on c.id = cm.class_id
                              where cm.person_id in (${mine})`, [accountId]),
    activity: await rows(db, `select app_code, person_id, class_id, event_type, occurred_at, object_type, object_title, score, max_score, duration_seconds
                                from activity_event where person_id in (${mine}) order by occurred_at`, [accountId]),
    apps: await rows(db, `select app_code, status, granted_at from app_access where account_id = $1`, [accountId]),
    // Details their school keeps and lets pupils see. The rest comes from the school (rule 21).
    pupil_details: await ownDetails(db, accountId),
    pupil_details_note: "Only the details your school lets pupils see are here. Your school may keep others. Ask your school for a full copy.",
    parent_emails_note: "If your school typed an email address for your parents, it is not here, because it is theirs. Ask your school.",
    legal_acceptances: await rows(db, `select document, version, accepted_at from legal_acceptance where account_id = $1 order by accepted_at`, [accountId]),
    emails_about_changes: await rows(db, `select e.subject, t.sent_at from parent_change_email_to t join parent_change_email e on e.id = t.email_id where t.account_id = $1 and t.sent_at is not null order by t.sent_at`, [accountId]),
    class_agreements: await rows(db, `select signer_name, version, accepted_at from class_agreement where account_id = $1 order by accepted_at`, [accountId]),
    product_emails: await productEmails(db, accountId),
    pupil_notices_seen: await rows(db, `select key_stage, version, parent_can_see, seen_at from pupil_notice_seen where account_id = $1 order by seen_at`, [accountId]),
    // A self-signed-up pupil's optional school (GDPR rule 18).
    school_pick: (await rows(db, `select d.name, d.town, p.picked_at from school_pick p join school_directory d on d.id = p.directory_id where p.account_id = $1`, [accountId]))[0] ?? null,
  };
}

/** The classes a person teaches now (active places, active classes), optionally only these ids. */
export async function taughtClasses(db, personId, only = null) {
  return (await db.query(
    `select c.id, c.school_id from class_member cm join class c on c.id = cm.class_id
      where cm.person_id = $1 and cm.role = 'teacher' and cm.status = 'active' and c.status = 'active'
        and ($2::uuid[] is null or c.id = any($2::uuid[]))`, [personId, only])).rows;
}

/** How an email shows a person: first name and family initial, as the rest of UMS. */
const shortName = (p) => `${p.given_name ?? ""}${p.family_name ? ` ${p.family_name[0]}.` : ""}`.trim() || "Someone";
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "es"}`;

/** Checks the address, makes the link row and emails it. */
async function emailLink(db, { who, kind, classIds, subject, intro, sendMail }) {
  if (!who.email) throw fail(409, "no_school_email", "Your account has no email address to send the link to");
  if (who.email_domain && !onDomain(who.email, who.email_domain)) {
    throw fail(409, "no_school_email", "Export links go only to your school email address, and your account uses another one");
  }
  const token = randomBytes(24).toString("base64url");
  const row = (await db.query(
    `insert into data_export (kind, group_id, school_id, person_id, account_id, class_ids, token_hash, expires_at)
     values ($1,$2,$3,$4,$5,$6,$7, now() + make_interval(hours => $8)) returning id, created_at, expires_at`,
    [kind, who.group_id, who.school_id, who.id, who.account_id, classIds, hash(token), LINK_HOURS])).rows[0];
  const url = `${config.publicUrl}/export/${token}`;
  const sent = await sendMail({ to: who.email, subject,
    text: `${intro}\n\nOpen this link, sign in with this account and your authenticator app code, and press Download:\n${url}\n\n`
      + `The link works once, for ${LINK_HOURS} hours. The school's admins get an email when an export is downloaded, with your name in it. `
      + `If you didn't ask for this, you can ignore it; nobody can use it without signing in as you.` });
  if (!sent) throw fail(503, "email_not_configured", "UMS can't send email yet, so it can't send the export link");
  return row;
}

const WHO = `select p.id, p.group_id, p.given_name, p.family_name, a.id as account_id, a.email, s.id as school_id, s.name as school_name, s.email_domain
               from person p join account a on a.id = p.account_id join school s on s.group_id = p.group_id
              where p.id = $1 and a.id = $2 and s.id = $3 and p.status = 'active'`;
const masked = (email) => email.replace(/^(.)[^@]*(@.*)$/, "$1***$2");

/**
 * A teacher asks for an export link. It goes to their account email, which
 * must be on the school's own email domain when the school has one.
 * sendMail is the mailer (tests pass their own). Returns { export, emailed_to }.
 */
export async function requestTeacherExport(db, { personId, accountId, schoolId, classIds = null, via = "ums", sendMail = send }) {
  const who = (await db.query(WHO, [personId, accountId, schoolId])).rows[0];
  if (!who) throw fail(404, "not_found", "No such school for this account");
  const classes = (await taughtClasses(db, personId, classIds)).filter((c) => c.school_id === schoolId);
  if (!classes.length) throw fail(404, "no_classes", "You don't teach any classes at this school");
  const row = await emailLink(db, { who, kind: "teacher_classes", classIds: classes.map((c) => c.id), sendMail,
    subject: `Your class export from ${who.school_name}`,
    intro: `You asked for an export of your classes at ${who.school_name} (${plural(classes.length, "class")}).` });
  await audit(db, { actorAccount: accountId, actorPerson: personId, capacity: `teacher:school:${schoolId}`, via, groupId: who.group_id,
    action: "export.request", targetType: "data_export", targetId: row.id, after: { kind: "teacher_classes", school_id: schoolId, classes: classes.length } });
  return { export: { id: row.id, classes: classes.length, expires_at: row.expires_at }, emailed_to: masked(who.email) };
}

/** Whether a person is an active school admin of the school now. */
async function isSchoolAdmin(db, personId, schoolId) {
  return (await db.query(`select 1 from membership where person_id = $1 and school_id = $2 and role = 'school_admin' and status = 'active'`,
    [personId, schoolId])).rowCount > 0;
}

/**
 * A school admin asks for an export of everything UMS keeps about the
 * school (in a group of schools, not the others): an emailed link, like a teacher's. Returns { export, emailed_to }.
 */
export async function requestSchoolExport(db, { personId, accountId, schoolId, via = "ums", sendMail = send }) {
  const who = (await db.query(WHO, [personId, accountId, schoolId])).rows[0];
  if (!who || !(await isSchoolAdmin(db, personId, schoolId))) throw fail(403, "not_school_admin", "Only the school's admins can export the whole school");
  const row = await emailLink(db, { who, kind: "school", classIds: [], sendMail,
    subject: `Your export of ${who.school_name}`,
    intro: `You asked for an export of everything mr-salih.org's school accounts keep about ${who.school_name}: people, classes, memberships, agreements and activity.` });
  await audit(db, { actorAccount: accountId, actorPerson: personId, capacity: `school_admin:school:${schoolId}`, via, groupId: who.group_id,
    action: "export.school_request", targetType: "data_export", targetId: row.id, after: { kind: "school", school_id: schoolId } });
  return { export: { id: row.id, kind: "school", expires_at: row.expires_at }, emailed_to: masked(who.email) };
}

/** The open export for a token, or a reason it can't be used. Reads only. */
export async function findExport(db, token) {
  if (typeof token !== "string" || !/^[\w-]{20,64}$/.test(token)) return { error: "not_found" };
  const e = (await db.query(`select * from data_export where token_hash = $1`, [hash(token)])).rows[0];
  if (!e) return { error: "not_found" };
  if (e.used_at) return { error: "used" };
  if (new Date(e.expires_at) <= new Date()) return { error: "expired" };
  return { export: e };
}

/**
 * Tells every active school admin of the school (with an email address) that
 * a bulk export was downloaded. A failed email is logged, not fatal: the
 * download is in the audit log either way.
 */
export async function notifySchoolAdmins(db, { e, what, flag = null, sendMail = send }) {
  const by = (await db.query(`select given_name, family_name from person where id = $1`, [e.person_id])).rows[0] ?? {};
  const school = (await db.query(`select name from school where id = $1`, [e.school_id])).rows[0];
  const admins = (await db.query(
    `select distinct a.email from membership m join person p on p.id = m.person_id join account a on a.id = p.account_id
      where m.school_id = $1 and m.role = 'school_admin' and m.status = 'active' and p.status = 'active' and a.status = 'active' and a.email is not null`,
    [e.school_id])).rows.map((r) => r.email);
  const role = e.kind === "school" ? "A school admin" : "A teacher";
  const text = `${role}, ${shortName(by)}, downloaded ${what} from ${school?.name ?? "your school"} on ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC.\n\n`
    + (flag?.flag === "high" ? `mr-salih.org flagged this as unusual (${flag.reason}) and has been alerted.\n\n` : "")
    + `Every bulk export is sent to the school's admins. If you didn't expect this one, contact mr-salih.org and quote export ${e.id}.`;
  let sent = 0;
  for (const to of admins) {
    try { if (await sendMail({ to, subject: `${school?.name ?? "School"}: a data export was downloaded`, text })) sent++; }
    catch (err) { console.error("[exports] admin notice:", why(err)); }
  }
  return sent;
}

/** Refuses anyone but the account that asked, and a school export by someone who is no longer a school admin. */
async function checkAsker(db, e, accountId) {
  if (e.account_id !== accountId) throw fail(403, "export_other_account", "Sign in with the account that asked for this export");
  if (e.kind === "school" && !(await isSchoolAdmin(db, e.person_id, e.school_id))) throw fail(403, "export_not_admin", "You're no longer a school admin here, so this export can't be downloaded");
}

/**
 * What to ask the apps for before the link is used: { apps, ask } for askApps
 * (src/appexports.js). Reads only, so the link still works if an app doesn't answer.
 */
export async function planAppExports(db, { token, accountId }) {
  const found = await findExport(db, token);
  if (found.error) throw fail(found.error === "not_found" ? 404 : 410, `export_${found.error}`, "This export link can't be used");
  const e = found.export;
  await checkAsker(db, e, accountId);
  let classes = null;
  if (e.kind === "school") {
    // In a group of schools: this school's classes and pupils only, because an app takes "school" as the whole group.
    if (await onlySchool(db, e.group_id, e.school_id)) classes = await schoolClasses(db, e.school_id);
  } else {
    classes = await classesWithPupils(db, (await taughtClasses(db, e.person_id, e.class_ids)).map((c) => c.id));
  }
  if (classes && !classes.length) return { apps: [], ask: null };
  return { apps: await appsForExport(db, e), ask: { personId: e.person_id, groupId: e.group_id, classes } };
}

/**
 * Uses the link: only the account that asked, once. A teacher's export leaves
 * out classes they no longer teach; a school export needs its asker to be a
 * school admin still. parts = the apps' answers (askApps), named in the file's
 * note and the audit log. Tells the school's admins. Returns { kind, data, filename }.
 */
export async function useExport(db, { token, accountId, parts = [], via = "ums", sendMail = send }) {
  const found = await findExport(db, token);
  if (found.error) throw fail(found.error === "not_found" ? 404 : 410, `export_${found.error}`, "This export link can't be used");
  const e = (await db.query(`select * from data_export where id = $1 for update`, [found.export.id])).rows[0];
  if (e.used_at) throw fail(410, "export_used", "This export link was already used");
  await checkAsker(db, e, accountId);
  await db.query(`update data_export set used_at = now() where id = $1`, [e.id]);
  let data, what, after, capacity;
  if (e.kind === "school") {
    const only = await onlySchool(db, e.group_id, e.school_id);
    data = await schoolExport(db, e.group_id, only);
    what = "an export of the whole school";
    after = { kind: "school", school_id: e.school_id, people: data.people.length, classes: data.classes.length };
    capacity = `school_admin:school:${e.school_id}`;
  } else {
    const still = (await taughtClasses(db, e.person_id, e.class_ids)).map((c) => c.id);
    data = await classesExport(db, still);
    what = `an export of ${plural(still.length, "class")}`;
    after = { kind: "teacher_classes", school_id: e.school_id, classes: still.length };
    capacity = `teacher:school:${e.school_id}`;
  }
  if (parts.length) {
    data.note = workNote(parts);
    if (data.only_school) data.note += " This school is in a group of schools, so the apps' part has the work of the pupils in this school's classes only.";
    after.apps = parts.filter((p) => p.ok).map((p) => p.code);
    after.apps_missing = parts.filter((p) => !p.ok).map((p) => p.code);
  }
  const flag = await audit(db, { actorAccount: accountId, actorPerson: e.person_id, capacity, via, groupId: e.group_id,
    action: "export.download", targetType: "data_export", targetId: e.id, after });
  await notifySchoolAdmins(db, { e, what, flag, sendMail });
  const short = (await db.query(`select short_code from school where id = $1`, [e.school_id])).rows[0]?.short_code ?? "school";
  return { kind: e.kind, data, filename: e.kind === "school" ? `${short}-export.json` : "class-export.json" };
}

/** Deletes export links that have expired (used or not); the audit log keeps the record. */
export async function sweepExports(db) {
  return (await db.query(`delete from data_export where expires_at < now()`)).rowCount;
}

export const _test = { hash };
