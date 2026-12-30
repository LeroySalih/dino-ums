// A school's optional record of a pupil's email address (Leroy, Dec 23 2026;
// GDPR design rules 2 and 10), and password help for a child whose parent set
// up their home account.
//
// A school pupil needs no email and is never asked for one. Where the school records
// them (setting pupil_emails, off by default), a school admin can add, change or
// remove one here. It is
// only for the pupil's account: "Forgot your password?" sends its link there. It
// is for contact, never a way to sign in (Leroy, Dec 30 2026): the pupil signs in
// with their username, and the sign-in page doesn't take the address.
//
// Every address lives in two places, the account row and the Keycloak user:
// Keycloak sends the link, so an address only UMS holds is no use for it.
import * as keycloak from "./keycloak.js";
import { audit } from "./people.js";
import { config } from "./config.js";
import { send } from "./mailer.js";
import { why } from "./why.js";
import { EMAIL, loginFree, normaliseLogin } from "./signup.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

let kcClient = keycloak;
/** Tests only: a stand-in Keycloak (null puts the real one back). */
export const _setKeycloak = (k) => { kcClient = k ?? keycloak; };

/** Pupils at a school matching part of a name, pupil ID or username, with the email address recorded. */
export async function findPupilEmails(db, schoolId, q, limit = 50) {
  const s = String(q ?? "").trim().slice(0, 60);
  if (!s) return [];
  return (await db.query(
    `select p.id, case when coalesce(p.given_name, p.family_name) is not null then short_name(p.given_name, p.family_name) end as name, m.pupil_code, a.username, a.email::text as email
       from person p join membership m on m.person_id = p.id and m.school_id = $1 and m.role = 'pupil' and m.status = 'active'
       join account a on a.id = p.account_id
      where p.status = 'active' and (concat_ws(' ', p.given_name, p.family_name) ilike $2 or m.pupil_code ilike $2 or a.username::text ilike $2)
      order by p.given_name, p.family_name, a.username limit $3`, [schoolId, `%${s.replace(/[\\%_]/g, (x) => `\\${x}`)}%`, limit])).rows;
}

/**
 * A school admin adds, changes or (blank) removes a pupil's email address.
 * Whoever reads that mailbox can choose the account's password, so only an
 * account that is this school's pupil and nothing else can be changed: not
 * one that is also staff, a parent, a site admin or in another group.
 */
export async function setPupilEmail(db, { schoolId, personId, email, actor, kc = kcClient }) {
  const p = (await db.query(
    `select p.id, p.group_id, a.id as account_id, a.keycloak_sub, a.username, a.email::text as email, s.pupil_emails,
            a.is_platform_admin or a.self_signed_up_at is not null or a.home_parent_account_id is not null
              or exists (select 1 from person o where o.account_id = a.id and o.id <> p.id)
              or exists (select 1 from membership o where o.person_id = p.id and o.status not in ('left','rejected') and (o.role <> 'pupil' or o.school_id <> $1))
              or exists (select 1 from group_role r where r.person_id = p.id)
              or exists (select 1 from guardianship g where g.guardian_person_id = p.id and g.status <> 'revoked') as shared
       from person p join account a on a.id = p.account_id join school s on s.id = $1
       join membership m on m.person_id = p.id and m.school_id = s.id and m.role = 'pupil' and m.status = 'active'
      where p.id = $2 and p.status = 'active' for update of a`, [schoolId, personId])).rows[0];
  if (!p) throw fail(404, "not_found", "No such pupil at this school");
  if (!p.pupil_emails) throw fail(409, "email_not_recorded", "The school doesn't record pupils' email addresses. Switch it on in Privacy and parents first");
  if (p.shared) throw fail(409, "shared_login", "This login is also used outside this school or for another role, so the school can't change its email address");
  if (!p.username) throw fail(409, "email_is_login", "This pupil signs in with this email address, so it can't be changed here. Ask mr-salih.org");
  const to = normaliseLogin(email) || null;
  if (to && (!EMAIL.test(to) || to.length > 254)) throw fail(400, "bad_request", "That email address doesn't look right");
  if (to === (p.email?.toLowerCase() ?? null)) return { person_id: p.id, changed: false };
  if (to && !(await loginFree(db, to, kc))) throw fail(409, "email_taken", "That email address already belongs to another account");
  await db.query(`update account set email = $2, email_verified_at = null where id = $1`, [p.account_id, to]);
  // Ids and whether there is an address only: never the address.
  await audit(db, { actorAccount: actor.accountId ?? null, actorPerson: actor.personId ?? null, capacity: actor.capacity ?? null, via: actor.via ?? null,
    groupId: p.group_id, action: "person.email", targetType: "person", targetId: p.id, before: { email: Boolean(p.email) }, after: { email: Boolean(to) } });
  // Last, so a Keycloak failure undoes the row.
  await kc.setEmail(p.keycloak_sub, to);
  try { await kc.setContactEmailOnly(p.keycloak_sub, Boolean(to)); } catch (e) {
    // Never leave an address there that signs in.
    await kc.setEmail(p.keycloak_sub, null).catch(() => {});
    throw e;
  }
  return { person_id: p.id, changed: true };
}

/**
 * Addresses schools recorded before Dec 30 2026 could also sign in. Marks them as contact only; safe to run
 * again. A pupil whose only login is their email address (no username) keeps signing in with it.
 */
export async function markContactEmails(db, { kc = kcClient } = {}) {
  const rows = (await db.query(
    `select distinct a.id, a.keycloak_sub from account a join person p on p.account_id = a.id
      where a.username is not null and a.email is not null and a.status <> 'deleted' and a.self_signed_up_at is null
        and (select l.after->>'email' from audit_log l where l.action = 'person.email' and l.target_id = p.id order by l.id desc limit 1) = 'true'`)).rows;
  for (const a of rows) if (await kc.getUser(a.keycloak_sub)) await kc.setContactEmailOnly(a.keycloak_sub, true);
  return rows.length;
}

/** At the start, then every ten minutes until it has worked once (Keycloak may start later). */
export function startContactEmails(db) {
  const run = async () => {
    try { await markContactEmails(db); clearInterval(timer); } catch (e) { console.error("[pupil emails] contact only:", why(e)); }
  };
  const timer = setInterval(run, 600_000).unref();
  run();
}

// --- a child's home account: the parent's email is the one we hold ----------------

/** One email per child in this many minutes, however often it is asked for. */
export const CHILD_HELP_MINUTES = 15;

/**
 * Someone typed a username on "a parent set up my account" (/signup/child-password).
 * If it is a child's home account, the parent gets an email with a link to the
 * page where they choose a new password, after signing in. Says nothing about
 * whether the account exists: the caller shows the same page either way.
 */
export async function askParentForPassword(db, { username, ip = null, sendMail = send }) {
  const c = (await db.query(
    `select c.id, g.id as group_id, p.email::text as parent_email from account c
       join account p on p.id = c.home_parent_account_id and p.status = 'active' and p.email is not null
       join person cp on cp.account_id = c.id join "group" g on g.id = cp.group_id and g.kind = 'home' and g.status = 'active'
      where lower(c.username::text) = $1 and c.status = 'active' for update of c`, [normaliseLogin(username)])).rows[0];
  if (!c) return { sent: false };
  const recent = (await db.query(
    `select 1 from audit_log where action = 'home.password_help' and target_id = $1 and occurred_at > now() - make_interval(mins => $2) limit 1`, [c.id, CHILD_HELP_MINUTES])).rowCount;
  if (recent) return { sent: false };
  const sent = await sendMail({ to: c.parent_email, subject: "Choose a new password for your child's account",
    text: `Someone asked for a new password for a home account you set up for your child on mr-salih.org.\n\n`
      + `To choose one, sign in with your own account: ${config.publicUrl}/account/children/${c.group_id}#password\n\n`
      + `If you did not expect this, you can ignore this email. The password stays the same.\n\nThis is a service email about your account.\n` });
  if (sent) await audit(db, { capacity: "system", via: "ums", groupId: c.group_id, action: "home.password_help", targetType: "account", targetId: c.id, ip });
  return { sent: Boolean(sent) };
}

/** The parent who set up a child's home account chooses a new password for it. */
export async function setChildPassword(db, { parentAccountId, groupId, password, password2, kc = kcClient }) {
  const c = (await db.query(
    `select a.id, a.keycloak_sub, a.username::text as username from account a join person p on p.account_id = a.id and p.group_id = $2
      where a.home_parent_account_id = $1 and a.status = 'active'`, [parentAccountId, groupId])).rows[0];
  if (!c) throw fail(404, "not_found", "No such home account");
  const pw = String(password ?? "");
  if (pw.length < 8 || pw.length > 128) throw fail(400, "bad_request", "The password needs 8 to 128 characters.");
  if (pw !== password2) throw fail(400, "bad_request", "The two passwords are different.");
  if (pw.toLowerCase() === c.username.toLowerCase()) throw fail(400, "bad_request", "The password can't be the username.");
  await audit(db, { actorAccount: parentAccountId, capacity: "guardian", via: "ums", groupId, action: "home.password", targetType: "account", targetId: c.id });
  await kc.setPassword(c.keycloak_sub, pw);
  return { account_id: c.id };
}

// --- accounts made before Dec 23 2026 ------------------------------------------------

/**
 * Accounts that hold an email address Keycloak doesn't know, so "Forgot your
 * password?" sends nothing: pupils who joined with an email as their login.
 * With apply, the address goes onto the Keycloak user. Returns ids only.
 */
export async function linkResetEmails(db, { apply = false, kc = kcClient } = {}) {
  const rows = (await db.query(
    `select id, keycloak_sub, coalesce(email::text, username::text) as address, email is null as in_username
       from account where status <> 'deleted' and (email is not null or username::text like '%_@_%._%') order by created_at`)).rows;
  const out = { checked: rows.length, linked: [], no_login: [], clash: [] };
  for (const a of rows) {
    const user = await kc.getUser(a.keycloak_sub);
    if (!user) { out.no_login.push(a.id); continue; }
    if (user.email && !a.in_username) continue;
    const address = a.address.toLowerCase();
    const other = await kc.findUserByEmail(address);
    const taken = a.in_username && (await db.query(`select 1 from account where email = $1 and id <> $2`, [address, a.id])).rowCount;
    if (taken || (other && other.id !== a.keycloak_sub)) { out.clash.push(a.id); continue; }
    if (apply) {
      if (a.in_username) await db.query(`update account set email = $2 where id = $1`, [a.id, address]);
      if (!user.email) await kc.setEmail(a.keycloak_sub, address);
    }
    out.linked.push(a.id);
  }
  return out;
}
